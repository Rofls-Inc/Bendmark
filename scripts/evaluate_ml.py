import argparse
import json
import math
import sys
from collections import Counter
from dataclasses import dataclass, replace
from pathlib import Path
from statistics import fmean, pstdev

from collect_ml_runs import MODES, save_json
from collect_abstock import TARGETS
from compose_smoke import SmokeError, require


FEATURE_NAMES = ("log_peak_p99_ms", "error_fraction", "log_peak_queue_length", "rejected_fraction")
RULE_LABELS = {"rejecting": "reject", "saturation": "saturation", "slow_responses": "slow"}
UNDETERMINED = "undetermined"


@dataclass(frozen=True)
class Example:
    run_id: str
    configuration: str
    label: str
    features: tuple[float, ...]
    rules: str


def agent_features(run):
    steps = run["steps"]
    attempts = sum(step["request_count"] for step in steps)
    require(run["status"] == "completed" and attempts > 0, "Нужен завершённый прогон с замерами")
    require(all(step["skipped_count"] == 0 and step["request_count"] > 0 for step in steps),
            "Есть пропуски генератора нагрузки или пустые ступени")
    errors = sum(step["errors"]["count"] for step in steps)
    require(0 <= errors <= attempts, "Некорректное число ошибок")
    return math.log1p(max(step["latency_ms"]["p99"] for step in steps)), errors / attempts


def features_for(run):
    common = agent_features(run)
    attempts = sum(step["request_count"] for step in run["steps"])
    telemetry = run["telemetry"]
    samples = telemetry["snapshots"]
    require(telemetry["status"] == "complete" and len(samples) >= 2, "Нужна полная телеметрия прогона")
    snapshots = [sample["snapshot"] for sample in samples]
    rejected = snapshots[-1]["rejected_total"] - snapshots[0]["rejected_total"]
    require(rejected >= 0, "Некорректные счётчики прогона")
    peak_queue = max(snapshot["queue_length"] or 0 for snapshot in snapshots)
    return (*common, math.log1p(peak_queue), rejected / attempts)


def rules_label(run):
    analysis = run["analysis"] or {}
    diagnosis = analysis.get("diagnosis") or {}
    if diagnosis.get("status") == "no_limit":
        return "healthy"
    return RULE_LABELS.get(diagnosis.get("cause"), UNDETERMINED)


def load_dataset(manifest, *, abstock=False):
    root = manifest.resolve().parent
    data = json.loads(manifest.read_text(encoding="utf-8"))
    require(data["schema_version"] == 1, "Неизвестная версия манифеста")
    require(data.get("source", "emulator") == ("abstock" if abstock else "emulator"),
            "Неверный источник манифеста")
    splits = {"train": [], "test": []}
    configuration_splits = {}
    settings_splits = {}
    run_ids = set()
    pairs = Counter()

    for entry in data["records"]:
        split, label, configuration = entry["split"], entry["label"], entry["configuration"]
        require(split in splits and label in MODES, "Неизвестная выборка или метка")
        require(configuration_splits.setdefault(configuration, split) == split,
                f"Конфигурация {configuration} есть и в train, и в test")
        path = (root / entry["path"]).resolve()
        require(path.is_relative_to(root / split), f"Файл не входит в выборку {split}: {path}")
        record = json.loads(path.read_text(encoding="utf-8"))
        require(record["schema_version"] == 1, f"Неизвестная версия записи {path.name}")
        require(all(entry[key] == record[key] for key in ("split", "label", "configuration")),
                f"Запись {path.name} расходится с манифестом")

        run = record["run"]
        run_id = run["id"]
        require(run_id not in run_ids, f"Повторный ID прогона {run_id}")
        run_ids.add(run_id)
        if abstock:
            require(split == "test" and label in TARGETS and run["scenario"]["target"]["url"] == TARGETS[label],
                    "Для ABStock нужны контрольные прогоны с меткой, соответствующей маршруту")
            plan = run["scenario"]["steps"]
            require(run["scenario"]["target"]["method"] == "GET" and plan == [
                {key: step[key] for key in ("target_rps", "duration_seconds")} for step in run["steps"]
            ], "Замеры ABStock не соответствуют сценарию")
            pairs[configuration, json.dumps(plan, sort_keys=True), label] += 1
            features = agent_features(run)
            require(math.isfinite(features[0]) and features[0] >= 0 and features[1] == 0, "Неверный замер ABStock")
            splits["test"].append(Example(run_id, configuration, label, features, rules_label(run)))
            continue
        emulator = {key: value for key, value in record["emulator"].items() if key not in {"mode", "seed"}}
        signature = json.dumps([emulator, run["scenario"]["steps"]], sort_keys=True)
        require(settings_splits.setdefault(signature, split) == split,
                "Одинаковые параметры эксперимента попали в train и test")

        features = features_for(run)
        require(all(math.isfinite(value) and value >= 0 for value in features), f"Некорректные признаки {path.name}")
        splits[split].append(Example(run_id, configuration, label, features, rules_label(run)))

    if abstock:
        for name, plan, _ in pairs:
            require(pairs[name, plan, "healthy"] == pairs[name, plan, "slow"],
                    f"Нет парных замеров для {name}")
    else:
        require({example.label for example in splits["train"]} == set(MODES), "В train нужны все четыре метки")
    require(splits["test"], "Выборка test пуста")
    return splits["train"], splits["test"]


def normalize(features, means, scales):
    return tuple((value - mean) / scale for value, mean, scale in zip(features, means, scales, strict=True))


def fit(train):
    columns = list(zip(*(example.features for example in train), strict=True))
    means = tuple(fmean(column) for column in columns)
    scales = tuple(pstdev(column) or 1.0 for column in columns)
    centroids = {}
    for label in MODES:
        group = [row.features for row in train if row.label == label]
        center = tuple(fmean(column) for column in zip(*group, strict=True))
        centroids[label] = normalize(center, means, scales)
    return means, scales, centroids


def scores(rows, prediction):
    counts = {label: dict.fromkeys((*MODES, UNDETERMINED), 0) for label in MODES}
    for row in rows:
        counts[row["label"]][row[prediction]] += 1
    correct = sum(counts[label][label] for label in MODES)
    return {"correct": correct, "total": len(rows), "accuracy": correct / len(rows), "confusion": counts}


def evaluate(train, test):
    means, scales, centroids = fit(train)
    rows = []
    for example in test:
        normalized = normalize(example.features, means, scales)
        prediction = min(MODES, key=lambda label: math.dist(normalized, centroids[label]))
        rows.append({
            "run_id": example.run_id,
            "configuration": example.configuration,
            "peak_p99_ms": round(math.expm1(example.features[0]), 3),
            "label": example.label,
            "classifier": prediction,
            "rules": example.rules,
        })
    return {
        "schema_version": 1,
        "model": {
            "method": "nearest_centroid",
            "features": FEATURE_NAMES[:len(means)],
            "means": means,
            "scales": scales,
            "centroids": centroids,
        },
        "train_size": len(train),
        "test_size": len(test),
        "classifier": scores(rows, "classifier"),
        "rules": scores(rows, "rules"),
        "classifier_only": sum(r["classifier"] == r["label"] != r["rules"] for r in rows),
        "rules_only": sum(r["rules"] == r["label"] != r["classifier"] for r in rows),
        "runs": rows,
    }


def main():
    parser = argparse.ArgumentParser(description="Сравнивает классификатор с правилами на отложенных прогонах")
    parser.add_argument("manifest", type=Path, help="Путь к manifest.json, созданному сборщиком #94")
    parser.add_argument("--abstock", type=Path, help="Контрольный манифест collect_abstock.py")
    args = parser.parse_args()

    try:
        train, test = load_dataset(args.manifest)
        report = evaluate(train, test)
        if args.abstock:
            _, external = load_dataset(args.abstock, abstock=True)
            require({r.run_id for r in external}.isdisjoint(r.run_id for r in train + test),
                    "Повторные ID между эмулятором и ABStock")
            common_train = [replace(r, features=r.features[:2]) for r in train]
            report["emulator_agent_only"] = evaluate(common_train, [replace(r, features=r.features[:2]) for r in test])
            report["abstock"] = evaluate(common_train, external)
        destination = (args.abstock or args.manifest).with_name("evaluation.json")
        save_json(destination, report)
    except (OSError, KeyError, TypeError, ValueError, SmokeError) as error:
        print(f"Оценка прервана. {error}", file=sys.stderr)
        return 1

    print(f"{'Метка':<14} {'Классификатор':<16} {'Правила':<16} Конфигурация")
    for row in report["runs"]:
        print(f"{row['label']:<14} {row['classifier']:<16} {row['rules']:<16} {row['configuration']}")
    print(f"Классификатор: {report['classifier']['correct']}/{len(test)}")
    print(f"Правила: {report['rules']['correct']}/{len(test)}")
    if args.abstock:
        for name, result in [("Эмулятор + телеметрия", report), ("Эмулятор", report["emulator_agent_only"]),
                             ("ABStock", report["abstock"])]:
            print(f"{name}: из {result['test_size']} верно ML {result['classifier']['correct']}, "
                  f"правила {result['rules']['correct']}; только ML {result['classifier_only']}, "
                  f"только правила {result['rules_only']}")
    print(f"Отчёт сохранён в {destination}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
