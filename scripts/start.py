"""Запуск Bendmark с телеметрией, локальным API регрессий и Vite."""

import argparse
import os
import shutil
import subprocess
import sys
from dataclasses import replace
from pathlib import Path
from threading import Thread

from regression_profiles import PROJECTS, ROOT
from serve_regression import RegressionServer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--abstock", type=Path, help="Путь к репозиторию ABStock для проверки коммитов")
    args = parser.parse_args()
    projects = dict(PROJECTS)
    stock = projects["abstock"]
    sibling = ROOT.parent.parent / "ABStockproj" / "ABStock"
    if args.abstock or (not stock.repo.is_dir() and sibling.is_dir()):
        projects["abstock"] = replace(stock, repo=(args.abstock or sibling).resolve())

    web = ROOT / "services/web"
    vite = web / "node_modules/vite/bin/vite.js"
    output = ROOT / "build/regressions"
    output.mkdir(parents=True, exist_ok=True)
    with RegressionServer(5081, projects, output) as server:
        for info in server.projects.values():
            if info.reason:
                print(f"{info.project.label}: {info.reason}", flush=True)
        lock = web / "package-lock.json"
        installed = web / "node_modules/.package-lock.json"
        if not vite.exists() or not installed.exists() or installed.stat().st_mtime < lock.stat().st_mtime:
            subprocess.run([shutil.which("npm.cmd" if os.name == "nt" else "npm") or "npm", "ci"],
                           cwd=web, check=True)
        subprocess.run([
            "docker", "compose", "-p", "bendmark", "-f", "docker-compose.yml",
            "-f", "docker-compose.telemetry.yml", "--profile", "emulator", "up", "-d", "--build", "--wait",
        ], cwd=ROOT, check=True)
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            print("Bendmark: http://127.0.0.1:5174/regressions", flush=True)
            subprocess.run(
                ["node", str(vite), "--host", "127.0.0.1", "--port", "5174", "--strictPort"],
                cwd=web, check=True,
                env={**os.environ, "COORDINATOR_URL": "http://127.0.0.1:5080",
                     "REGRESSION_URL": "http://127.0.0.1:5081"},
            )
        finally:
            server.shutdown()
            server.cancel.set()
            print("Чтобы остановить контейнеры: docker compose -p bendmark -f docker-compose.yml "
                  "-f docker-compose.telemetry.yml --profile emulator stop")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except (OSError, subprocess.CalledProcessError) as error:
        sys.exit(f"Ошибка запуска (проверьте Docker, Node.js и свободные порты 5081 и 5174): {error}")
