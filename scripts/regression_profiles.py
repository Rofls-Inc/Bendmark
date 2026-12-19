"""Доверенные локальные профили стендов для поиска регрессий."""

from dataclasses import dataclass
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
COMPOSE_DIR = ROOT / "scripts/regression"


@dataclass(frozen=True)
class Scenario:
    id: str
    label: str
    payload: dict
    threshold_ms: float
    margin_ms: float

    @property
    def target_rps(self):
        return self.payload["steps"][-1]["target_rps"]

    def describe(self):
        return {
            "id": self.id,
            "label": self.label,
            "target": self.payload["target"],
            "steps": self.payload["steps"],
            "threshold_ms": self.threshold_ms,
            "margin_ms": self.margin_ms,
        }


@dataclass(frozen=True)
class Project:
    id: str
    label: str
    repo: Path
    fast: str
    slow: str
    source_path: str
    scenarios: dict[str, Scenario]
    dockerfile: str = "Dockerfile"
    app_env: tuple[str, ...] = ()

    @property
    def compose_file(self):
        return COMPOSE_DIR / f"{self.id}.yml"


def scenario(id, label, name, url, steps, threshold_ms, margin_ms, method="GET", headers=None):
    target = {"url": url, "method": method}
    if headers:
        target["headers"] = headers
    return Scenario(id, label, {
        "name": name,
        "target": target,
        "steps": [{"target_rps": rps, "duration_seconds": seconds} for rps, seconds in steps],
    }, threshold_ms, margin_ms)


def scenarios(*items):
    return {item.id: item for item in items}


PROJECTS = {
    "emulator": Project(
        "emulator", "Эмулятор", ROOT, "91f435e0c8de0e767bf7e394b348b353207966ac", "aa3e0a24f7816d6394ac93ed090e35dbaba57835",
        "services/emulator",
        scenarios(scenario("work", "Обработка запроса", "emulator-regression-113",
                           "http://emulator:8080/work", [(5, 4), (30, 6)], 1000, 100)),
    ),
    "abstock": Project(
        "abstock", "ABStock", ROOT.parent / "ABStock",
        "d0e030efeebd88481b841b50f486292557388eee", "fce300898a16488213081edd26d109f31ccc4b90", "",
        scenarios(
            scenario("homepage", "Главная страница", "abstock-regression-homepage",
                     "http://abstock:8080/", [(5, 5), (30, 10)], 500, 50),
            scenario("negotiate", "Согласование SignalR", "abstock-regression-negotiate",
                     "http://abstock:8080/_blazor/negotiate?negotiateVersion=1", [(5, 5), (20, 10)],
                     500, 50, method="POST",
                     headers={"Accept": "application/json", "X-Requested-With": "XMLHttpRequest"}),
        ),
    ),
}
