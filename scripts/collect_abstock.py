"""Парные контрольные прогоны ABStock на запущенном стенде Bendmark."""

import argparse
import sys
from pathlib import Path
from uuid import uuid4

from collect_ml_runs import ROOT, execute_run, make_scenario, save_json
from compose_smoke import SmokeError, require


TARGETS = {"healthy": "http://abstock:8080/", "slow": "http://abstock-slow:8081/"}
PROFILES = ((3, 6, 9), (6, 12, 18), (10, 20, 30))


def collect(output, repeats):
    records = []
    for repeat in range(repeats):
        for index, rates in enumerate(PROFILES):
            name = "abstock-" + "-".join(map(str, rates))
            # Чередуем порядок, чтобы первым не всегда шёл прямой запрос.
            labels = list(TARGETS)
            if (repeat + index) % 2:
                labels.reverse()
            for label in labels:
                planned = make_scenario(name, rates, 3)
                planned["target"]["url"] = TARGETS[label]
                print(f"{name}: {label}", flush=True)
                run = execute_run(planned)
                require(run["scenario"]["target"]["url"] == TARGETS[label]
                        and run["scenario"]["steps"] == planned["steps"]
                        and len(run["steps"]) == len(rates), "Сценарий не совпадает с планом")
                require(all(step["request_count"] > 0 and not step["skipped_count"]
                            and not step["errors"]["count"] for step in run["steps"]),
                        "Пропуски или ошибки: нельзя считать этот замер чистым контролем задержки")
                path = f"test/{run['id']}.json"
                entry = dict(split="test", configuration=name, label=label, path=path)
                save_json(output / path, dict(schema_version=1, **entry, run=run))
                records.append(entry)
    save_json(output / "manifest.json", dict(schema_version=1, source="abstock", records=records))
    print(output / "manifest.json")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=ROOT / "build/ml-runs")
    parser.add_argument("--repeats", type=int, default=1)
    args = parser.parse_args()
    if args.repeats < 1:
        parser.error("--repeats должен быть положительным")
    try:
        collect(args.output_dir / f"abstock-{uuid4().hex}", args.repeats)
    except (SmokeError, OSError, ValueError, KeyError) as error:
        sys.exit(f"Сбор остановлен: {error}")
