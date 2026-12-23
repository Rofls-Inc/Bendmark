"""Найти первый коммит с повышенным p99 для выбранного проекта."""

import argparse
import subprocess
import sys
import tempfile
from dataclasses import replace
from pathlib import Path

from check_revision import LABELS, SearchCancelled, checkpoint, resolve_commit, save_json, verify_revision
from regression_profiles import PROJECTS, ROOT


def git(repo, *args):
    return subprocess.check_output(["git", "-C", str(repo), *args], text=True)


def commit_range(repo, fast, slow):
    later = git(repo, "rev-list", "--first-parent", "--reverse", f"{fast}..{slow}").splitlines()
    if not later or resolve_commit(repo, f"{later[0]}^") != fast:
        raise ValueError("Быстрый коммит должен быть предком медленного по цепочке первых родителей")
    return [fast, *later]


def write_progress(output, progress):
    temporary = output / "progress.tmp"
    save_json(temporary, progress)
    temporary.replace(output / "progress.json")


def check_commit(project, scenario, revision, phase, output, progress):
    checkpoint()
    progress["checking_commit"] = revision
    write_progress(output, progress)
    print(f"Проверяю {revision[:12]} ({phase})", flush=True)

    check_dir = output / f"check-{len(progress['checks']) + 1:02d}-{revision[:12]}"
    check_dir.mkdir()

    def record_attempt(report, status, reason, p99):
        progress["attempts"].append({
            "commit": revision,
            "phase": phase,
            "status": status,
            "reason": reason,
            "p99_ms": p99,
            "report": f"{check_dir.name}/{report}",
        })
        write_progress(output, progress)

    result = verify_revision(project, scenario, revision, check_dir, record_attempt)
    checkpoint()
    record = {
        "commit": revision,
        "phase": phase,
        "status": result["status"],
        "reason": result["reason"],
        "p99_ms": result.get("p99_ms"),
        "summary": f"{check_dir.name}/result.json",
        "reports": [f"{check_dir.name}/{path}" for path in result["reports"]],
        "logs": [f"{check_dir.name}/{path}" for path in result["logs"]],
    }
    progress["checks"].append(record)
    progress["checking_commit"] = None
    write_progress(output, progress)
    print(f"{revision[:12]} — {LABELS[record['status']]}. {record['reason']}", flush=True)
    return record


def unexpected(record, expected):
    if record["status"] == "insufficient_data":
        return f"{record['commit'][:12]}: {record['reason']}"
    return (
        f"{record['commit'][:12]}: ожидалось «{LABELS[expected]}», "
        f"получено «{LABELS[record['status']]}». {record['reason']}"
    )


def compare_pair(before, after):
    return " ".join(
        unexpected(record, expected)
        for record, expected in ((before, "normal"), (after, "slowdown"))
        if record["status"] != expected
    )


def search(project, scenario, commits, output, progress):
    lo, hi = 0, len(commits) - 1
    fast = check_commit(project, scenario, commits[lo], "boundary", output, progress)
    slow = check_commit(project, scenario, commits[hi], "boundary", output, progress)
    boundary_error = compare_pair(fast, slow)
    if boundary_error:
        return boundary_error

    while hi - lo > 1:
        mid = (lo + hi) // 2
        record = check_commit(project, scenario, commits[mid], "search", output, progress)
        if record["status"] == "insufficient_data":
            return f"{record['commit'][:12]}: {record['reason']}"
        if record["status"] == "normal":
            lo = mid
        else:
            hi = mid
        progress["remaining_range"] = {"fast": commits[lo], "slow": commits[hi]}
        write_progress(output, progress)

    before = check_commit(project, scenario, commits[lo], "confirmation", output, progress)
    after = check_commit(project, scenario, commits[hi], "confirmation", output, progress)
    confirmation_error = compare_pair(before, after)
    if confirmation_error:
        # Противоречивый коммит больше не может служить границей поиска.
        for index, record, expected in ((lo, before, "normal"), (hi, after, "slowdown")):
            if record["status"] != expected:
                edge = "fast" if expected == "normal" else "slow"
                confirmed = {item["commit"] for item in progress["checks"]
                             if item["phase"] != "confirmation" and item["status"] == expected}
                candidates = range(index - 1, -1, -1) if edge == "fast" else range(index + 1, len(commits))
                fallback = commits[0] if edge == "fast" else commits[-1]
                progress["remaining_range"][edge] = next(
                    (commits[i] for i in candidates if commits[i] in confirmed), fallback,
                )
        return "Повторная проверка не подтвердила границу. " + confirmation_error

    diff = output / "regression.diff"
    with diff.open("wb") as stream:
        subprocess.run(
            ["git", "-C", str(project.repo), "diff", "--no-ext-diff", "--no-textconv", "--binary",
             before["commit"], after["commit"], "--"],
            stdout=stream, check=True,
        )
    progress.update(
        status="found",
        result={
            "first_slow_commit": after["commit"],
            "diff": diff.name,
            "before": before,
            "after": after,
        },
    )
    return None


def initial_progress(project, scenario, commits):
    return {
        "status": "running",
        "project": project.id,
        "scenario": scenario.id,
        "commits": commits,
        "remaining_range": {"fast": commits[0], "slow": commits[-1]},
        "checking_commit": None,
        "target_rps": scenario.target_rps,
        "steps": scenario.payload["steps"],
        "threshold_ms": scenario.threshold_ms,
        "margin_ms": scenario.margin_ms,
        "checks": [],
        "attempts": [],
    }


def run_search(project, scenario, commits, output):
    progress = initial_progress(project, scenario, commits)
    write_progress(output, progress)
    try:
        reason = search(project, scenario, commits, output, progress)
    except SearchCancelled:
        progress.update(status="cancelled", checking_commit=None)
        reason = None
    except (OSError, subprocess.CalledProcessError) as error:
        reason = str(error)
    except KeyboardInterrupt:
        reason = "Поиск прерван пользователем"
    if reason:
        progress.update(status="insufficient_data", reason=reason, checking_commit=None)
    write_progress(output, progress)
    return progress


def main(default_output=ROOT / "build/regressions", *, emulator_only=False):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fast", help="Коммит до замедления")
    parser.add_argument("slow", help="Коммит после замедления")
    if not emulator_only:
        parser.add_argument("--project", choices=PROJECTS, default="emulator")
        parser.add_argument("--scenario", help="Сценарий из профиля проекта")
    parser.add_argument("--repo", type=Path, help="Git-репозиторий с проверяемыми коммитами")
    parser.add_argument("--output-dir", type=Path, default=default_output)
    args = parser.parse_args()
    project = PROJECTS[getattr(args, "project", "emulator")]
    if args.repo:
        project = replace(project, repo=args.repo.resolve())
    scenario = project.scenarios.get(getattr(args, "scenario", None) or next(iter(project.scenarios)))
    if scenario is None:
        parser.error(f"Доступные сценарии: {', '.join(project.scenarios)}")
    try:
        fast = resolve_commit(project.repo, args.fast)
        slow = resolve_commit(project.repo, args.slow)
        commits = commit_range(project.repo, fast, slow)
        args.output_dir.mkdir(parents=True, exist_ok=True)
        output = Path(tempfile.mkdtemp(prefix="bisect-", dir=args.output_dir.resolve()))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        print(f"Не удалось начать поиск. {error}", file=sys.stderr)
        return 2

    print(f"Ход поиска: {output / 'progress.json'}", flush=True)
    progress = run_search(project, scenario, commits, output)
    reason = progress.get("reason")
    if reason:
        remaining = progress["remaining_range"]
        print(f"{reason} Остался диапазон {remaining['fast'][:12]}..{remaining['slow'][:12]}.")
        return 2

    result = progress["result"]
    print(f"Первый медленный коммит: {result['first_slow_commit']}")
    print(f"Diff: {output / result['diff']}")
    for record in (result["before"], result["after"]):
        print(f"Отчёт {record['commit'][:12]}: {output / record['reports'][-1]}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
