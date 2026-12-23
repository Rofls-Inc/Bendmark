"""Собрать выбранную ревизию и измерить p99 через Bendmark."""

import argparse
import json
import math
import os
import signal
import subprocess
import sys
import tempfile
import time
from collections import deque
from contextvars import ContextVar
from dataclasses import replace
from pathlib import Path
from statistics import median
from uuid import UUID, uuid4

from compose_smoke import SmokeError, request_json, require, wait_for_analysis
from regression_profiles import COMPOSE_DIR, PROJECTS, ROOT


MAX_ATTEMPTS = 3
cancel_event = ContextVar("cancel_event", default=None)


class SearchCancelled(Exception):
    pass


def checkpoint():
    event = cancel_event.get()
    if event and event.is_set():
        raise SearchCancelled


def run_stage(command, timeout, **kwargs):
    if cancel_event.get() is None:
        return subprocess.run(command, timeout=timeout, **kwargs)
    checkpoint()
    deadline = time.monotonic() + timeout
    # Compose запускает дочерние процессы. Останавливаем только группу этой проверки.
    with subprocess.Popen(command, start_new_session=os.name != "nt", **kwargs) as process:
        try:
            while process.poll() is None:
                checkpoint()
                if time.monotonic() >= deadline:
                    raise subprocess.TimeoutExpired(command, timeout)
                cancel_event.get().wait(0.2)
        finally:
            if process.poll() is None:
                if os.name == "nt":
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], capture_output=True)
                    if process.poll() is None:
                        process.kill()
                else:
                    os.killpg(process.pid, signal.SIGKILL)
        return subprocess.CompletedProcess(command, process.returncode)


LABELS = {
    "normal": "норма",
    "slowdown": "замедление",
    "insufficient_data": "недостаточно данных",
}


def save_json(path, data):
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n",
        encoding="utf-8",
    )


def resolve_commit(repo, revision):
    return subprocess.check_output(
        ["git", "-C", str(repo), "rev-parse", "--verify", "--end-of-options", f"{revision}^{{commit}}"],
        text=True,
    ).strip()


def export_source(project, commit, directory):
    archive = directory / "source.tar"
    source = directory / "source"
    source.mkdir()
    paths = ["--", project.source_path] if project.source_path else []
    subprocess.run(
        ["git", "-C", str(project.repo), "archive", "--output", str(archive), commit, *paths],
        check=True,
    )
    subprocess.run(["tar", "-xf", str(archive), "-C", str(source)], check=True)
    context = source / project.source_path
    require(context.resolve().is_relative_to(source.resolve()), "Контекст находится вне репозитория")
    source = context
    dockerfile = source / project.dockerfile
    require(dockerfile.resolve().is_relative_to(source.resolve()) and dockerfile.is_file(),
            "В этом коммите нет Dockerfile внутри контекста сборки")
    return source


def collect_run(api, scenario):
    checkpoint()
    duration = sum(step["duration_seconds"] for step in scenario.payload["steps"])
    deadline = time.monotonic() + duration + 50
    created = request_json(api, "POST", "/runs", deadline, payload=scenario.payload, expected_status=201)
    run_id = str(UUID(created["id"]))
    run = wait_for_analysis(api, run_id, deadline, allow_failed_run=True, checkpoint=checkpoint)
    require(run["id"] == run_id, "Координатор вернул отчёт другого прогона")
    return run


def assess_run(run, scenario):
    if run["status"] != "completed":
        return "insufficient_data", run.get("error") or f"Прогон завершился со статусом {run['status']}", None

    steps = run["steps"]
    measured = [(step["index"], step["target_rps"], step["duration_seconds"]) for step in steps]
    planned = [
        (index, step["target_rps"], step["duration_seconds"])
        for index, step in enumerate(scenario.payload["steps"], start=1)
    ]
    if measured != planned or any(step["request_count"] <= 0 for step in steps):
        return "insufficient_data", "Нет полных замеров по сценарию", None

    p99 = steps[-1]["latency_ms"]["p99"]
    if not math.isfinite(p99) or p99 < 0:
        return "insufficient_data", "Некорректный p99", None
    if any(step["skipped_count"] for step in steps):
        return "insufficient_data", "Агент пропустил запросы", p99
    if any(step["errors"]["count"] for step in steps):
        return "insufficient_data", "В прогоне есть ошибки запросов", p99
    analysis = run["analysis"]
    if analysis["status"] not in {"found", "not_found"}:
        return "insufficient_data", analysis.get("message") or "Не удалось получить анализ прогона", p99
    if abs(p99 - scenario.threshold_ms) <= scenario.margin_ms:
        return "insufficient_data", f"p99 {p99:g} мс близок к порогу", p99
    status = "slowdown" if p99 > scenario.threshold_ms else "normal"
    return status, f"p99 на {scenario.target_rps:g} запр/с: {p99:g} мс", p99


def measure(api, scenario, commit, output, result, on_attempt, *, repeat_all=False):
    samples = []
    for number in range(1, MAX_ATTEMPTS + 1):
        run = collect_run(api, scenario)
        report = output / f"run-{number}.json"
        save_json(report, {"commit": commit, "run": run})
        result["reports"].append(report.name)
        status, reason, p99 = assess_run(run, scenario)
        result.update(status=status, reason=reason, p99_ms=p99)
        if on_attempt is not None:
            on_attempt(report.name, status, reason, p99)
        print(f"Прогон {number}. {reason}. Отчёт: {report}", flush=True)
        if status == "insufficient_data":
            if repeat_all:
                break
            continue
        if not repeat_all:
            break
        samples.append(p99)
    if repeat_all:
        result["samples_ms"] = samples
        if len(samples) == MAX_ATTEMPTS:
            value = median(samples)
            result.update(status="slowdown" if value > scenario.threshold_ms else "normal",
                          reason=f"Медиана p99: {value:g} мс", p99_ms=value)


def compose_stage(compose, env, output, args, failure, timeout, *, retry_registry=False):
    with output.open("w+", encoding="utf-8") as log:
        for attempt in range(2 if retry_registry else 1):
            start = log.tell()
            try:
                completed = run_stage(
                    [*compose, *args], cwd=ROOT, env=env, stdout=log, stderr=subprocess.STDOUT,
                    timeout=timeout,
                )
            except subprocess.TimeoutExpired as error:
                raise SmokeError(f"{failure}. Истекло время ожидания ({timeout} с). Журнал: {output.name}") from error
            if completed.returncode == 0:
                return

            log.seek(start)
            details = " ".join(deque((line.strip() for line in log if line.strip()), maxlen=4))
            registry_timeout = "failed to resolve source metadata" in details and "TLS handshake timeout" in details
            if not registry_timeout:
                raise SmokeError(f"{failure}. {details}")
            if not retry_registry or attempt:
                raise SmokeError(f"{failure}. Docker не дождался ответа реестра образов.")
            log.write("\nПовторная попытка сборки после тайм-аута реестра образов Docker.\n")
            log.flush()


def check_revision(project, scenario, commit, output, result, on_attempt, *, repeat_all=False):
    checkpoint()
    docker = subprocess.run(
        ["docker", "info", "--format", "{{.ServerVersion}}"], capture_output=True, text=True, timeout=15,
    )
    require(docker.returncode == 0, f"Docker недоступен. {docker.stderr.strip()}")
    checkpoint()
    with tempfile.TemporaryDirectory(prefix="bendmark-revision-source-") as name:
        source = export_source(project, commit, Path(name))
        env = {**os.environ, "REVISION_SOURCE": str(source), "OPENAI_API_KEY": "",
               "REVISION_DOCKERFILE": project.dockerfile}
        compose = [
            "docker", "compose", "-p", f"bendmark-revision-{uuid4().hex}",
            "-f", str(ROOT / "docker-compose.yml"), "-f", str(COMPOSE_DIR / "stand.yml"),
            "-f", str(project.compose_file),
        ]
        if project.app_env:
            overrides = Path(name) / "environment.json"
            environment = [line.replace("$", "$$") for line in project.app_env]
            save_json(overrides, {"services": {project.id: {"environment": environment}}})
            compose.extend(["-f", str(overrides)])
        compose.extend(["--profile", project.id])
        try:
            services = ["coordinator", project.id]
            compose_stage(compose, env, output / "build.log", ["build", "--with-dependencies", *services],
                          "Не удалось собрать стенд", 900, retry_registry=True)
            compose_stage(compose, env, output / "startup.log",
                          ["up", "--no-build", "-d", "--wait", "--wait-timeout", "180", *services],
                          "Стенд не прошёл проверку готовности", 240)
            if project.id == "application":
                # The application image can be distroless. Probe it from the analyzer.
                probe = """import sys, time, urllib.request
for attempt in range(30):
    try:
        with urllib.request.urlopen(sys.argv[1], timeout=2) as response:
            print(response.status)
            break
    except OSError as error:
        print(error)
        time.sleep(1)
else:
    sys.exit(1)
"""
                compose_stage(compose, env, output / "probe.log",
                              ["exec", "-T", "analyzer", "python", "-c", probe, scenario.payload["target"]["url"]],
                              "Приложение не отвечает на контрольный GET", 100)
            address = subprocess.check_output(
                [*compose, "port", "coordinator", "5080"], cwd=ROOT, env=env, text=True, timeout=15,
            ).strip()
            require(address.startswith("127.0.0.1:"), f"Не найден локальный порт координатора: {address}")
            measure(f"http://{address}", scenario, commit, output, result, on_attempt, repeat_all=repeat_all)
        finally:
            try:
                subprocess.run([*compose, "down", "--volumes", "--rmi", "local"],
                               cwd=ROOT, env=env, check=True, timeout=60)
            except (OSError, subprocess.SubprocessError) as error:
                print(f"Не удалось удалить временный стенд {compose[3]}: {error}", file=sys.stderr)


def verify_revision(project, scenario, commit, output, on_attempt=None, *, repeat_all=False):
    result = {
        "commit": commit,
        "status": "insufficient_data",
        "target_rps": scenario.target_rps,
        "threshold_ms": scenario.threshold_ms,
        "margin_ms": scenario.margin_ms,
        "reports": [],
    }
    try:
        check_revision(project, scenario, commit, output, result, on_attempt, repeat_all=repeat_all)
    except (OSError, SmokeError, subprocess.SubprocessError, KeyError, TypeError, ValueError) as error:
        result.update(status="insufficient_data", reason=str(error), p99_ms=None)
    result["logs"] = [name for name in ("build.log", "startup.log", "probe.log") if (output / name).is_file()]
    save_json(output / "result.json", result)
    return result


def main(default_output=ROOT / "build/regression-revisions", *, emulator_only=False):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revision", help="Полный или сокращённый хеш коммита")
    if not emulator_only:
        parser.add_argument("--project", choices=PROJECTS, default="emulator")
        parser.add_argument("--scenario", help="Сценарий из профиля проекта")
    parser.add_argument("--repo", type=Path, help="Git-репозиторий с этим коммитом")
    parser.add_argument("--output-dir", type=Path, default=default_output)
    args = parser.parse_args()
    project = PROJECTS[getattr(args, "project", "emulator")]
    if args.repo:
        project = replace(project, repo=args.repo.resolve())
    scenario = project.scenarios.get(getattr(args, "scenario", None) or next(iter(project.scenarios)))
    if scenario is None:
        parser.error(f"Доступные сценарии: {', '.join(project.scenarios)}")

    try:
        commit = resolve_commit(project.repo, args.revision)
        args.output_dir.mkdir(parents=True, exist_ok=True)
        output = Path(tempfile.mkdtemp(prefix=f"{commit[:12]}-", dir=args.output_dir.resolve()))
    except (OSError, subprocess.CalledProcessError) as error:
        print(f"Недостаточно данных. {error}", file=sys.stderr)
        return 2

    result = verify_revision(project, scenario, commit, output)
    summary = output / "result.json"
    print(f"Результат — {LABELS[result['status']]}. {result['reason']}. Сводка: {summary}")
    return {"normal": 0, "slowdown": 1, "insufficient_data": 2}[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
