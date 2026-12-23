"""Compare two revisions using the same Bendmark stack and workload."""

import argparse
import os
import re
import subprocess
import sys
import tempfile
from dataclasses import replace
from pathlib import Path

from check_revision import resolve_commit, save_json, verify_revision
from regression_profiles import PROJECTS, ROOT, Project, scenario as make_scenario

MIN_DELTA_MS = 20
MIN_GROWTH_PERCENT = 25
EXIT = {"passed": 0, "regression": 1, "insufficient_data": 2}
LABEL = {"passed": "Регрессии по заданным порогам нет", "regression": "Обнаружена регрессия",
         "insufficient_data": "Недостаточно данных"}


def application_profile(repo, dockerfile, port, endpoint, rps, duration, context=".", app_env=""):
    for path in (context, dockerfile):
        if not re.fullmatch(r"[a-zA-Z0-9_./-]+", path) or path.startswith("/") or ".." in path.split("/"):
            raise ValueError("Контекст и Dockerfile должны находиться внутри репозитория")
    if not re.fullmatch(r"/(?!/)[a-zA-Z0-9_./?&=%+~-]*", endpoint):
        raise ValueError("Укажите путь GET внутри контейнера, например /api/items")
    if not (1 <= port <= 65535 and 2 <= rps <= 1000 and 1 <= duration <= 120):
        raise ValueError("Порт 1–65535, нагрузка 2–1000 запр/с, длительность 1–120 с")
    workload = make_scenario("get", "GET", "bendmark-action", f"http://application:{port}{endpoint}",
                             [(min(5, rps - 1), 4), (rps, duration)], 1000, 100)
    source = "" if Path(context) == Path(".") else Path(context).as_posix()
    entries = tuple(line for line in app_env.splitlines() if line.strip())
    if any(not re.fullmatch(r"[a-zA-Z_][a-zA-Z_0-9]*=.*", line) for line in entries):
        raise ValueError("Для каждой переменной приложения укажите KEY=value на отдельной строке")
    return Project("application", "Docker", repo, "", "", source, {"get": workload}, dockerfile, entries)


def compare(base, candidate, min_growth=MIN_GROWTH_PERCENT):
    if any(item["status"] == "insufficient_data" for item in (base, candidate)):
        return {"status": "insufficient_data"}
    before, after = base["p99_ms"], candidate["p99_ms"]
    delta = after - before
    growth = 100 * delta / before if before else None
    slower = delta >= MIN_DELTA_MS and delta >= before * min_growth / 100
    crossed = base["status"] == "normal" and candidate["status"] == "slowdown"
    return {"status": "regression" if slower or crossed else "passed", "delta_ms": delta,
            "growth_percent": growth, "crossed_threshold": crossed}


def markdown(report):
    verdict = report["status"]
    lines = [f"## Bendmark · {LABEL[verdict]}", "",
             f"Профиль **{report['project']} / {report['scenario']}** · последняя ступень "
             f"**{report['base']['target_rps']:g} запр/с**", "",
             "| Версия | Коммит | p99 по прогонам, мс | Медиана, мс |",
             "|---|---|---:|---:|"]
    for key, title in (("base", "До"), ("candidate", "После")):
        data = report[key]
        samples = ", ".join(f"{p:.2f}" for p in data.get("samples_ms", [])) or "—"
        value = "нет данных" if data["status"] == "insufficient_data" else f"{data['p99_ms']:.2f}"
        lines.append(f"| {title} | `{data['commit'][:12]}` | {samples} | {value} |")
    if verdict == "insufficient_data":
        lines.extend(["", "Сравнение невозможно. Причина в result.json соответствующей версии."])
    else:
        growth = report["growth_percent"]
        percent = f" ({growth:+.1f}%)" if growth is not None else ""
        lines.extend(["", f"**Изменение p99** {report['delta_ms']:+.2f} мс{percent}."])
    lines.extend(["", f"Проверка падает при росте минимум на {report.get('min_growth', MIN_GROWTH_PERCENT)}% и {MIN_DELTA_MS} мс "
                  f"одновременно или при переходе из нормы за порог {report['base']['threshold_ms']:g} мс "
                  f"(зона неопределённости ±{report['base']['margin_ms']:g} мс)."])
    return "\n".join(lines) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base")
    parser.add_argument("candidate")
    parser.add_argument("--project", choices=[*PROJECTS, "application"], default="emulator")
    parser.add_argument("--dockerfile", default="Dockerfile")
    parser.add_argument("--context", default=".")
    parser.add_argument("--app-env", default="")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--endpoint", default="/")
    parser.add_argument("--target-rps", type=int, default=30)
    parser.add_argument("--duration", type=int, default=10)
    parser.add_argument("--max-regression", type=int, default=MIN_GROWTH_PERCENT)
    parser.add_argument("--scenario")
    parser.add_argument("--repo", type=Path)
    parser.add_argument("--output-dir", type=Path, default=ROOT / "build/performance-gate")
    args = parser.parse_args()
    if args.max_regression <= 0:
        parser.error("Порог роста p99 должен быть положительным")
    if args.project == "application":
        try:
            project = application_profile(Path.cwd(), args.dockerfile, args.port, args.endpoint,
                                          args.target_rps, args.duration, args.context, args.app_env)
        except ValueError as error:
            parser.error(str(error))
    else:
        project = PROJECTS[args.project]
    if args.repo:
        project = replace(project, repo=args.repo.resolve())
    scenario = project.scenarios.get(args.scenario or next(iter(project.scenarios)))
    if scenario is None:
        parser.error(f"Доступные сценарии: {', '.join(project.scenarios)}")
    try:
        commits = [resolve_commit(project.repo, ref) for ref in (args.base, args.candidate)]
    except (OSError, subprocess.CalledProcessError):
        parser.error("Проверьте, что обе ревизии доступны локально")
    args.output_dir.mkdir(parents=True, exist_ok=True)
    output = Path(tempfile.mkdtemp(dir=args.output_dir.resolve(), prefix="comparison-"))
    report = {"project": project.id, "scenario": scenario.id, "min_growth": args.max_regression}
    for key, sha in zip(("base", "candidate"), commits):
        directory = output / key
        directory.mkdir()
        report[key] = verify_revision(project, scenario, sha, directory, repeat_all=True)
    report.update(compare(report["base"], report["candidate"], args.max_regression))
    save_json(output / "comparison.json", report)
    summary = markdown(report)
    (output / "summary.md").write_text(summary, encoding="utf-8")
    print(summary, f"\nОтчёты: {output}")
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as file:
            print(f"status={report['status']}", file=file)
            growth = report.get("growth_percent")
            print(f"growth={growth if growth is not None else ''}", file=file)
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a", encoding="utf-8") as file:
            file.write(summary)
        if report["status"] == "regression":
            print(f"::error title=Bendmark::p99 вырос с {report['base']['p99_ms']:.2f} "
                  f"до {report['candidate']['p99_ms']:.2f} мс. Подробнее в Summary.")
        elif report["status"] == "insufficient_data":
            print("::error title=Bendmark::Недостаточно данных. Проверьте result.json в артефакте.")
    return EXIT[report["status"]]


if __name__ == "__main__":
    sys.exit(main())
