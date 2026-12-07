"""Локальный API для поиска замедления эмулятора из «Лаборатории»."""

import argparse
import json
import re
import subprocess
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock, Thread
from urllib.parse import urlsplit
from uuid import uuid4

from find_emulator_regression import ROOT, commit_range, initial_progress, resolve_commit, run_search, write_progress


@dataclass
class SearchJob:
    commits: list[str]
    output: Path
    worker: Thread

    def snapshot(self):
        try:
            return json.loads((self.output / "progress.json").read_text(encoding="utf-8"))
        except FileNotFoundError:
            return initial_progress(self.commits)


class RegressionServer(ThreadingHTTPServer):
    def __init__(self, port, repo, commits, output):
        super().__init__(("127.0.0.1", port), RegressionHandler)
        self.repo = repo
        self.commits = commits
        self.output = output
        self.jobs = {}
        self.latest_search = None
        self.lock = Lock()

    def start_search(self, commits):
        with self.lock:
            if self.latest_search and self.jobs[self.latest_search].worker.is_alive():
                return None

            search_id = uuid4().hex
            output = self.output / search_id
            output.mkdir()
            worker = Thread(target=self.run_job, args=(commits, output))
            self.jobs[search_id] = SearchJob(commits, output, worker)
            self.latest_search = search_id
            worker.start()
            return search_id

    def run_job(self, commits, output):
        try:
            run_search(self.repo, commits, output)
        except Exception as error:
            progress = initial_progress(commits)
            path = output / "progress.json"
            if path.exists():
                progress = json.loads(path.read_text(encoding="utf-8"))
            progress.update(
                status="insufficient_data", reason=str(error), checking_commit=None,
            )
            write_progress(output, progress)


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
            self.json_reply(200, {
                "commits": self.server.commits,
                "latest_search": self.server.latest_search,
            })
            return

        match = SEARCH_PATH.fullmatch(path)
        job = self.server.jobs.get(match[1]) if match else None
        if job is None:
            self.json_reply(404, {"detail": "Поиск не найден"})
            return
        progress = job.snapshot()
        artifact = match[2]
        if artifact is None:
            self.json_reply(200, progress)
            return

        result = progress.get("result") or {}
        allowed = {attempt["report"] for attempt in progress["attempts"]}
        allowed.update(report for check in progress["checks"] for report in check["reports"])
        if artifact not in allowed and artifact != result.get("diff"):
            self.json_reply(404, {"detail": "Файл не найден"})
            return
        try:
            data = (job.output / artifact).read_bytes()
        except FileNotFoundError:
            self.json_reply(404, {"detail": "Файл не найден"})
            return
        media_type = "text/plain; charset=utf-8" if artifact == result.get("diff") else "application/json"
        self.reply(200, data, media_type)

    def do_POST(self):
        if not self.local_host():
            return
        if self.path != "/regression/searches":
            self.json_reply(404, {"detail": "Маршрут не найден"})
            return
        if self.headers.get_content_type() != "application/json":
            self.json_reply(415, {"detail": "Нужен запрос application/json"})
            return

        commits = self.server.commits
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 1024:
                raise ValueError
            request = json.loads(self.rfile.read(size))
            lo = commits.index(request["fast"])
            hi = commits.index(request["slow"])
            if lo >= hi:
                raise ValueError
        except (ValueError, KeyError, TypeError):
            self.json_reply(400, {"detail": "Укажите два коммита из доступного диапазона в порядке истории"})
            return

        search_id = self.server.start_search(commits[lo:hi + 1])
        if search_id is None:
            self.json_reply(409, {"detail": "Поиск уже выполняется"})
            return
        self.json_reply(201, {"id": search_id})


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=ROOT)
    parser.add_argument("--fast", default="91f435e")
    parser.add_argument("--slow", default="demo/115-emulator-bisect")
    parser.add_argument("--port", type=int, default=5081)
    parser.add_argument("--output-dir", type=Path, default=ROOT / "build/lab-regression")
    args = parser.parse_args()
    try:
        fast = resolve_commit(args.repo, args.fast)
        slow = resolve_commit(args.repo, args.slow)
        commits = commit_range(args.repo, fast, slow)
        args.output_dir.mkdir(parents=True, exist_ok=True)
        with RegressionServer(args.port, args.repo, commits, args.output_dir) as server:
            print(f"API поиска запущен на http://127.0.0.1:{server.server_port}", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        return
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    main()
