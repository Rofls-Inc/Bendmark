#!/usr/bin/env python3
"""Generate a local Compose override for additional named agents (no Docker socket in UI)."""
import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def override(count: int) -> dict:
    if not 3 <= count <= 32:
        raise ValueError("Локальный пул: от 3 до 32 контейнеров; в UI можно выбрать от 1.")
    extra = {f"agent-{i}": {"extends": {"file": "docker-compose.yml", "service": "agent-2"}}
             for i in range(4, count + 1)}
    return {"services": {**extra, "coordinator": {
        "environment": {f"Agent__Addresses__{i - 1}": f"http://agent-{i}:50051" for i in range(4, count + 1)},
        "depends_on": {name: {"condition": "service_healthy"} for name in extra},
    }}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("count", type=int, choices=range(3, 33), metavar="3..32")
    args = parser.parse_args()
    path = ROOT / "docker-compose.agents.generated.yml"
    path.write_text(json.dumps(override(args.count), indent=2) + "\n")
    print(f"Создан {path.name}. Из корня проекта выполните:")
    print("docker compose -f docker-compose.yml -f docker-compose.agents.generated.yml up -d --build")
