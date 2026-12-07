"""Проверить p99 эмулятора, собранного из указанного коммита."""

import argparse
import json
import math
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from uuid import UUID, uuid4

from compose_smoke import SmokeError, request_json, require, wait_for_analysis


ROOT = Path(__file__).resolve().parents[1]
SCENARIO = {
    "name": "emulator-regression-113",
    "target": {"url": "http://emulator:8080/work", "method": "GET"},
    "steps": [
        {"target_rps": 5, "duration_seconds": 4},
        {"target_rps": 30, "duration_seconds": 6},
    ],
}
THRESHOLD_MS = 1000
MARGIN_MS = 100
MAX_ATTEMPTS = 3
EMULATOR_ENV = {
    "EMULATOR_MODE": "saturation",
    "EMULATOR_WORKERS": "16",
    "EMULATOR_QUEUE_SIZE": "64",
    "EMULATOR_SERVICE_TIME": "50ms",
    "EMULATOR_SLOW_DELAY": "5s",
    "EMULATOR_JITTER": "0s",
    "EMULATOR_OUTLIER_RATE": "0",
    "EMULATOR_OUTLIER_DELAY": "0s",
    "EMULATOR_SEED": "1",
}
# У каждого вызова своя сеть, база прогонов и свободный порт координатора.
COMPOSE_OVERRIDE = """\
services:
  abstock:
    ports: !reset []
  agent:
    ports: !reset []
  analyzer:
    ports: !reset []
  coordinator:
    ports: !override ["127.0.0.1::5080"]
  emulator:
    ports: !reset []
    build:
      context: ${REVISION_EMULATOR_SOURCE:?}
"""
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


def export_emulator(repo, commit, directory):
    archive = directory / "emulator.tar"
    subprocess.run(
        ["git", "-C", str(repo), "archive", "--output", str(archive), commit, "services/emulator"],
        check=True,
    )
    subprocess.run(["tar", "-xf", str(archive), "-C", str(directory)], check=True)
    return directory / "services/emulator"


def collect_run(api):
    deadline = time.monotonic() + 60
    created = request_json(api, "POST", "/runs", deadline, payload=SCENARIO, expected_status=201)
    run_id = str(UUID(created["id"]))
    run = wait_for_analysis(api, run_id, deadline)
    require(run["id"] == run_id, "Координатор вернул отчёт другого прогона")
    return run


def assess_run(run):
    steps = run["steps"]
    measured = [(step["index"], step["target_rps"], step["duration_seconds"]) for step in steps]
    planned = [
        (index, step["target_rps"], step["duration_seconds"])
        for index, step in enumerate(SCENARIO["steps"], start=1)
    ]
    if measured != planned or any(step["request_count"] <= 0 for step in steps):
        return "insufficient_data", "Нет полных замеров по сценарию #113"

    if any(step["skipped_count"] for step in steps):
        return "insufficient_data", "Агент пропустил запросы"
    if any(step["errors"]["count"] for step in steps):
        return "insufficient_data", "В прогоне есть ошибки запросов"

    p99 = steps[-1]["latency_ms"]["p99"]
    if not math.isfinite(p99) or p99 < 0:
        return "insufficient_data", "Некорректный p99"
    if abs(p99 - THRESHOLD_MS) <= MARGIN_MS:
        return "insufficient_data", f"p99 {p99:g} мс близок к порогу"
    status = "slowdown" if p99 > THRESHOLD_MS else "normal"
    return status, f"p99 на 30 запр/с: {p99:g} мс"


def measure(api, commit, output, result, on_attempt=None):
    for number in range(1, MAX_ATTEMPTS + 1):
        run = collect_run(api)
        report = output / f"run-{number}.json"
        save_json(report, {"commit": commit, "run": run})
        result["reports"].append(report.name)
        status, reason = assess_run(run)
        step = next((step for step in run["steps"] if step["target_rps"] == SCENARIO["steps"][-1]["target_rps"]), None)
        p99 = step["latency_ms"]["p99"] if step is not None else None
        if on_attempt is not None:
            on_attempt(report.name, status, reason, p99)
        print(f"Прогон {number}. {reason}. Отчёт: {report}", flush=True)
        if status != "insufficient_data":
            result["p99_ms"] = p99
            break
    result.update(status=status, reason=reason)


def check_revision(repo, commit, output, result, on_attempt=None):
    docker = subprocess.run(
        ["docker", "info", "--format", "{{.ServerVersion}}"], capture_output=True, text=True,
    )
    require(docker.returncode == 0, f"Docker недоступен. {docker.stderr.strip()}")
    with tempfile.TemporaryDirectory(prefix="bendmark-emulator-source-") as name:
        directory = Path(name)
        source = export_emulator(repo, commit, directory)
        override = directory / "compose.override.yml"
        override.write_text(COMPOSE_OVERRIDE, encoding="utf-8")
        env = {
            **os.environ,
            **EMULATOR_ENV,
            "REVISION_EMULATOR_SOURCE": str(source),
            "Telemetry__Url": "http://emulator:8080/telemetry",
            "Telemetry__TargetOrigin": "http://emulator:8080",
            "OPENAI_API_KEY": "",
        }
        project = f"bendmark-revision-{uuid4().hex}"
        compose = [
            "docker", "compose", "-p", project,
            "-f", str(ROOT / "docker-compose.yml"), "-f", str(override),
            "--profile", "emulator",
        ]
        try:
            subprocess.run(
                [*compose, "up", "--build", "-d", "--wait", "--wait-timeout", "180", "coordinator", "emulator"],
                cwd=ROOT, env=env, check=True,
            )
            address = subprocess.check_output(
                [*compose, "port", "coordinator", "5080"], cwd=ROOT, env=env, text=True,
            ).strip()
            require(address.startswith("127.0.0.1:"), f"Не найден локальный порт координатора: {address}")
            measure(f"http://{address}", commit, output, result, on_attempt)
        finally:
            cleanup = subprocess.run(
                [*compose, "down", "--volumes", "--rmi", "local"], cwd=ROOT, env=env,
            )
            if cleanup.returncode:
                print(f"Не удалось удалить временный стенд {project}", file=sys.stderr)


def verify_revision(repo, commit, output, on_attempt=None):
    result = {
        "commit": commit,
        "status": "insufficient_data",
        "target_rps": SCENARIO["steps"][-1]["target_rps"],
        "threshold_ms": THRESHOLD_MS,
        "margin_ms": MARGIN_MS,
        "reports": [],
    }
    try:
        check_revision(repo, commit, output, result, on_attempt)
    except (OSError, SmokeError, subprocess.CalledProcessError, KeyError, TypeError, ValueError) as error:
        result["reason"] = str(error)

    save_json(output / "result.json", result)
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("revision", help="Полный или сокращённый хеш коммита")
    parser.add_argument("--repo", type=Path, default=ROOT, help="Git-репозиторий с этим коммитом")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "build/emulator-revisions")
    args = parser.parse_args()

    try:
        commit = resolve_commit(args.repo, args.revision)
        args.output_dir.mkdir(parents=True, exist_ok=True)
        output = Path(tempfile.mkdtemp(prefix=f"{commit[:12]}-", dir=args.output_dir.resolve()))
    except (OSError, subprocess.CalledProcessError) as error:
        print(f"Недостаточно данных. {error}", file=sys.stderr)
        return 2

    result = verify_revision(args.repo, commit, output)
    summary = output / "result.json"
    print(f"Результат — {LABELS[result['status']]}. {result['reason']}. Сводка: {summary}")
    return {"normal": 0, "slowdown": 1, "insufficient_data": 2}[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
