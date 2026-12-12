"""Записать три одинаковых прогона для одной сборки эмулятора."""

import argparse
import json
import subprocess
import time
from pathlib import Path

from compose_smoke import SmokeError, request_json, require, wait_for_analysis

SCENARIO = {
    "name": "emulator-regression-113",
    "target": {"url": "http://emulator:8080/work", "method": "GET"},
    "steps": [
        {"target_rps": 5, "duration_seconds": 4},
        {"target_rps": 30, "duration_seconds": 6},
    ],
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--api", default="http://127.0.0.1:5080")
    args = parser.parse_args()
    revision = subprocess.check_output(
        ["git", "-C", str(Path(__file__).resolve().parents[1]), "rev-parse", "HEAD"],
        text=True,
    ).strip()
    args.output.mkdir(parents=True, exist_ok=False)
    print(f"Эмулятор собран из {revision}", flush=True)

    for number in range(1, 4):
        deadline = time.monotonic() + 60
        created = request_json(
            args.api, "POST", "/runs", deadline, payload=SCENARIO, expected_status=201
        )
        run = wait_for_analysis(args.api, created["id"], deadline)
        path = args.output / f"{number}.json"
        path.write_text(
            json.dumps({"commit": revision, "run": run}, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        steps = run["steps"]
        require(len(steps) == len(SCENARIO["steps"]), f"Неполный прогон: {path}")
        for step in steps:
            print(
                f"Прогон {number}, {step['target_rps']:g} запр/с: "
                f"p99 {step['latency_ms']['p99']:.1f} мс, "
                f"ошибок {step['errors']['rate_percent']:g}%, "
                f"пропусков {step['skipped_count']}",
                flush=True,
            )
            require(step["request_count"] > 0, f"Нет завершённых запросов: {path}")
            require(step["skipped_count"] == 0, f"Агент пропустил запросы: {path}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, SmokeError, subprocess.CalledProcessError) as error:
        raise SystemExit(str(error))
