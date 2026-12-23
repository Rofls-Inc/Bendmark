"""Локальный API раздела «Регрессии»."""

import argparse
import json
import re
import subprocess
from dataclasses import dataclass, replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Lock, Thread
from urllib.parse import urlsplit
from uuid import uuid4

from check_revision import cancel_event
from find_regression import commit_range, initial_progress, resolve_commit, run_search, write_progress
from regression_profiles import PROJECTS, ROOT, Project


@dataclass
class ProjectRange:
    project: Project
    commits: list[str]
    reason: str | None = None

    def describe(self):
        return {
            "id": self.project.id,
            "label": self.project.label,
            "scenarios": [scenario.describe() for scenario in self.project.scenarios.values()],
            "commits": self.commits,
            "reason": self.reason,
        }


def load_range(project):
    if not project.repo.is_dir():
        return ProjectRange(project, [], f"Укажите локальный Git-репозиторий через --repo {project.id} ПУТЬ.")
    try:
        fast = resolve_commit(project.repo, project.fast)
        slow = resolve_commit(project.repo, project.slow)
        return ProjectRange(project, commit_range(project.repo, fast, slow))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        return ProjectRange(project, [], f"Недоступен диапазон {project.fast}…{project.slow}. {error}")


def with_load(scenario, steps):
    if not isinstance(steps, list) or len(steps) != len(scenario.payload["steps"]):
        raise ValueError
    for step in steps:
        if not isinstance(step, dict) or set(step) != {"target_rps", "duration_seconds"}:
            raise ValueError
        for key, limit in (("target_rps", 1000), ("duration_seconds", 120)):
            if type(step[key]) is not int or not 1 <= step[key] <= limit:
                raise ValueError
    return replace(scenario, payload={**scenario.payload, "steps": steps})


class RegressionServer(ThreadingHTTPServer):
    def __init__(self, port, projects, output):
        self.projects = {project.id: load_range(project) for project in projects.values()}
        self.output = output
        self.latest_search = self.latest_completed_search()
        self.worker = None
        self.cancel = Event()
        self.lock = Lock()
        super().__init__(("127.0.0.1", port), RegressionHandler)

    def latest_completed_search(self):
        latest = None
        latest_time = 0
        for path in self.output.glob("*/progress.json"):
            if not SEARCH_ID.fullmatch(path.parent.name):
                continue
            try:
                modified = path.stat().st_mtime_ns
                progress = read_progress(path.parent)
                if progress["status"] != "running" and modified > latest_time:
                    latest = path.parent.name
                    latest_time = modified
            except (OSError, ValueError, TypeError, KeyError) as error:
                print(f"Не удалось прочитать сохранённый поиск {path.parent.name}: {error}", flush=True)
        return latest

    def start_search(self, project, scenario, commits):
        with self.lock:
            if self.worker and self.worker.is_alive():
                return None

            search_id = uuid4().hex
            output = self.output / search_id
            output.mkdir()
            write_progress(output, initial_progress(project, scenario, commits))
            self.cancel = Event()
            self.worker = Thread(target=self.run_job, args=(project, scenario, commits, output), daemon=False)
            self.latest_search = search_id
            self.worker.start()
            return search_id

    def stop_search(self, search_id):
        with self.lock:
            if search_id != self.latest_search or not self.worker or not self.worker.is_alive():
                return False
            self.cancel.set()
            return True

    def run_job(self, project, scenario, commits, output):
        cancel_event.set(self.cancel)
        try:
            run_search(project, scenario, commits, output)
        except Exception as error:
            progress = read_progress(output)
            progress.update(status="insufficient_data", reason=str(error), checking_commit=None)
            write_progress(output, progress)


def read_progress(output):
    progress = json.loads((output / "progress.json").read_text(encoding="utf-8"))
    # Результаты прежнего API относятся к единственному сценарию эмулятора.
    progress.setdefault("project", "emulator")
    progress.setdefault("scenario", "work")
    return progress


SEARCH_ID = re.compile(r"[0-9a-f]{32}")

SEARCH_PATH = re.compile(r"/regression/searches/([0-9a-f]{32})(?:/files/(.+))?")


class RegressionHandler(BaseHTTPRequestHandler):
    def reply(self, status, payload, media_type="application/json; charset=utf-8"):
        self.send_response(status)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(payload)

    def json_reply(self, status, payload):
        self.reply(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"))

    def local_host(self):
        if self.headers.get("Host") in {
            f"127.0.0.1:{self.server.server_port}",
            f"localhost:{self.server.server_port}",
        }:
            return True
        self.json_reply(403, {"detail": "API поиска доступен на локальном адресе"})
        return False

    def do_GET(self):
        if not self.local_host():
            return
        path = urlsplit(self.path).path
        if path == "/regression/config":
            latest = self.server.latest_search
            selection = None
            if latest:
                progress = read_progress(self.server.output / latest)
                selection = {
                    "project": progress["project"],
                    "scenario": progress["scenario"],
                    "fast": progress["commits"][0],
                    "slow": progress["commits"][-1],
                    "steps": progress.get("steps"),
                }
            self.json_reply(200, {
                "projects": [project.describe() for project in self.server.projects.values()],
                "latest_search": latest,
                "latest_selection": selection,
            })
            return

        match = SEARCH_PATH.fullmatch(path)
        if not match:
            self.json_reply(404, {"detail": "Поиск не найден"})
            return
        output = self.server.output / match[1]
        try:
            progress = read_progress(output)
        except FileNotFoundError:
            self.json_reply(404, {"detail": "Поиск не найден"})
            return
        artifact = match[2]
        if artifact is None:
            self.json_reply(200, progress)
            return

        result = progress.get("result") or {}
        allowed = {attempt["report"] for attempt in progress["attempts"]}
        allowed.update(report for check in progress["checks"] for report in check["reports"])
        logs = {log for check in progress["checks"] for log in check.get("logs", [])}
        if artifact not in allowed and artifact not in logs and artifact != result.get("diff"):
            self.json_reply(404, {"detail": "Файл не найден"})
            return
        try:
            data = (output / artifact).read_bytes()
        except FileNotFoundError:
            self.json_reply(404, {"detail": "Файл не найден"})
            return
        media_type = "application/json" if artifact in allowed else "text/plain; charset=utf-8"
        self.reply(200, data, media_type)

    def do_POST(self):
        if not self.local_host():
            return
        stop = re.fullmatch(r"/regression/searches/([0-9a-f]{32})/stop", self.path)
        if not stop and self.path != "/regression/searches":
            self.json_reply(404, {"detail": "Маршрут не найден"})
            return
        if self.headers.get_content_type() != "application/json":
            self.json_reply(415, {"detail": "Нужен запрос application/json"})
            return
        if stop:
            if self.server.stop_search(stop[1]):
                self.json_reply(202, {"status": "stopping"})
            else:
                self.json_reply(409, {"detail": "Поиск уже завершён"})
            return

        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 1024:
                raise ValueError
            request = json.loads(self.rfile.read(size))
            selected = self.server.projects[request["project"]]
            scenario = selected.project.scenarios[request["scenario"]]
            if selected.reason:
                self.json_reply(400, {"detail": selected.reason})
                return
            commits = selected.commits
            lo = commits.index(request["fast"])
            hi = commits.index(request["slow"])
            if lo >= hi:
                raise ValueError
        except (ValueError, KeyError, TypeError):
            self.json_reply(400, {"detail": "Выберите проект, его сценарий и два коммита из диапазона проекта в порядке истории"})
            return

        if "steps" in request:
            try:
                scenario = with_load(scenario, request["steps"])
            except ValueError:
                self.json_reply(400, {"detail": "Для каждой ступени задайте целые 1–1000 запр/с и 1–120 с"})
                return
        search_id = self.server.start_search(selected.project, scenario, commits[lo:hi + 1])
        if search_id is None:
            self.json_reply(409, {"detail": "Поиск уже выполняется"})
            return
        self.json_reply(201, {"id": search_id})


def main(*, legacy=False):
    parser = argparse.ArgumentParser(description=__doc__)
    if legacy:
        parser.add_argument("--repo", type=Path, default=ROOT)
        parser.add_argument("--fast", default=PROJECTS["emulator"].fast)
        parser.add_argument("--slow", default=PROJECTS["emulator"].slow)
    else:
        parser.add_argument("--repo", nargs=2, action="append", default=[], metavar=("ПРОЕКТ", "ПУТЬ"))
        parser.add_argument("--range", nargs=3, action="append", default=[],
                            metavar=("ПРОЕКТ", "ПЕРВЫЙ", "ПОСЛЕДНИЙ"))
    parser.add_argument("--port", type=int, default=5081)
    parser.add_argument("--output-dir", type=Path, default=ROOT / ("build/lab-regression" if legacy else "build/regressions"))
    args = parser.parse_args()
    projects = dict(PROJECTS)
    if legacy:
        projects["emulator"] = replace(projects["emulator"], repo=args.repo.resolve(), fast=args.fast, slow=args.slow)
    else:
        for project_id, path in args.repo:
            if project_id not in projects:
                parser.error(f"Неизвестный проект: {project_id}")
            projects[project_id] = replace(projects[project_id], repo=Path(path).resolve())
        for project_id, fast, slow in args.range:
            if project_id not in projects:
                parser.error(f"Неизвестный проект: {project_id}")
            projects[project_id] = replace(projects[project_id], fast=fast, slow=slow)
    try:
        args.output_dir.mkdir(parents=True, exist_ok=True)
        with RegressionServer(args.port, projects, args.output_dir) as server:
            print(f"API поиска запущен на http://127.0.0.1:{server.server_port}", flush=True)
            try:
                server.serve_forever()
            finally:
                server.cancel.set()
    except KeyboardInterrupt:
        return
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    main()
