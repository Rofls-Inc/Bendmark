import os
import subprocess
import sys
from threading import Event, Timer
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from check_revision import assess_run, cancel_event, compose_stage, run_stage
from serve_regression import with_load
from compose_smoke import SmokeError
from find_regression import run_search
from regression_profiles import PROJECTS


class RegressionTests(unittest.TestCase):
    def setUp(self):
        self.project = PROJECTS["abstock"]
        self.scenario = self.project.scenarios["homepage"]

    def test_custom_load_does_not_modify_profile(self):
        steps = [dict(step) for step in self.scenario.payload["steps"]]
        steps[-1]["target_rps"] = 45
        self.assertEqual(with_load(self.scenario, steps).target_rps, 45)
        self.assertEqual(self.scenario.target_rps, 30)
        for invalid in (0, True, 1.5, 1001):
            steps[-1]["target_rps"] = invalid
            with self.assertRaises(ValueError):
                with_load(self.scenario, steps)

    def test_stop_interrupts_process_and_skips_remaining_commits(self):
        event = Event()
        token = cancel_event.set(event)
        self.addCleanup(cancel_event.reset, token)

        def verify(*args):
            Timer(0.3, event.set).start()
            run_stage([sys.executable, "-c", "import time; time.sleep(15)"], 5)
            self.fail("Проверка не прервалась")

        with tempfile.TemporaryDirectory() as output, patch("find_regression.verify_revision", side_effect=verify) as check:
            progress = run_search(self.project, self.scenario, ["a", "b"], Path(output))
        self.assertEqual(progress["status"], "cancelled")
        self.assertIsNone(progress["checking_commit"])
        self.assertEqual(check.call_count, 1)

    def test_discards_errors_skips_and_p99_near_threshold(self):
        steps = [
            {**step, "index": index, "request_count": 25, "skipped_count": 0,
             "errors": {"count": 0}, "latency_ms": {"p99": 700}}
            for index, step in enumerate(self.scenario.payload["steps"], start=1)
        ]
        run = {"status": "completed", "analysis": {"status": "found"}, "steps": steps}
        self.assertEqual(assess_run(run, self.scenario)[0], "slowdown")
        for mutation in (
            {"skipped_count": 1},
            {"errors": {"count": 1}},
            {"latency_ms": {"p99": 490}},
            {"duration_seconds": 1},
        ):
            with self.subTest(mutation=mutation):
                candidate = {**run, "steps": [steps[0], {**steps[-1], **mutation}]}
                self.assertEqual(assess_run(candidate, self.scenario)[0], "insufficient_data")

    def test_confirmation_disagreement_reopens_range(self):
        commits = [digit * 40 for digit in "abc"]
        statuses = iter(["normal", "slowdown", "normal", "slowdown", "slowdown"])

        def verify(project, scenario, revision, output, on_attempt):
            self.assertIs(project, self.project)
            self.assertIs(scenario, self.scenario)
            return {"status": next(statuses), "reason": "контрольный замер", "reports": [], "logs": []}

        with tempfile.TemporaryDirectory() as output, patch("find_regression.verify_revision", verify):
            progress = run_search(self.project, self.scenario, commits, Path(output))

        self.assertEqual(progress["status"], "insufficient_data")
        self.assertEqual(progress["remaining_range"], {"fast": commits[0], "slow": commits[2]})
        self.assertIn("Повторная проверка не подтвердила границу", progress["reason"])
        self.assertNotIn("result", progress)

    def test_build_failure_preserves_range_and_logs(self):
        commits = [digit * 40 for digit in "abc"]
        verdicts = [
            {"status": "normal", "reason": "p99 в норме", "reports": [], "logs": []},
            {"status": "slowdown", "reason": "p99 выше порога", "reports": [], "logs": []},
            {"status": "insufficient_data", "reason": "Не удалось собрать стенд", "reports": [], "logs": ["build.log"]},
        ]
        with tempfile.TemporaryDirectory() as output, patch("find_regression.verify_revision", side_effect=verdicts):
            progress = run_search(self.project, self.scenario, commits, Path(output))

        self.assertEqual(progress["status"], "insufficient_data")
        self.assertEqual(progress["remaining_range"], {"fast": commits[0], "slow": commits[2]})
        self.assertIn("Не удалось собрать стенд", progress["reason"])
        self.assertTrue(progress["checks"][-1]["logs"][0].endswith("/build.log"))


class ComposeStageTests(unittest.TestCase):
    registry_error = (
        "target analyzer: failed to resolve source metadata for python:3.12-slim: TLS handshake timeout\n"
    )

    @staticmethod
    def result(status, message):
        def run(command, *, stdout, **kwargs):
            os.write(stdout.fileno(), message.encode())
            return subprocess.CompletedProcess(command, status)
        return run

    def test_retries_registry_timeout_and_keeps_both_attempts(self):
        attempts = iter([self.result(1, self.registry_error), self.result(0, "Build succeeded\n")])
        with tempfile.TemporaryDirectory() as output, patch("check_revision.subprocess.run") as run:
            run.side_effect = lambda *args, **kwargs: next(attempts)(*args, **kwargs)
            log = Path(output) / "build.log"
            compose_stage(["docker", "compose"], {}, log, ["build"], "Сбой сборки", 10, retry_registry=True)
            self.assertEqual(run.call_count, 2)
            self.assertIn(self.registry_error, log.read_text())
            self.assertIn("Build succeeded", log.read_text())

    def test_still_failing_registry_gets_short_reason(self):
        with tempfile.TemporaryDirectory() as output, patch(
            "check_revision.subprocess.run", side_effect=self.result(1, self.registry_error),
        ) as run:
            log = Path(output) / "build.log"
            with self.assertRaisesRegex(SmokeError, "Docker не дождался ответа реестра образов"):
                compose_stage(["docker", "compose"], {}, log, ["build"], "Сбой сборки", 10, retry_registry=True)
            self.assertEqual(run.call_count, 2)
            self.assertEqual(log.read_text().count(self.registry_error), 2)

    def test_does_not_retry_compile_failure(self):
        with tempfile.TemporaryDirectory() as output, patch(
            "check_revision.subprocess.run", side_effect=self.result(1, "compiler error\n"),
        ) as run:
            with self.assertRaisesRegex(SmokeError, "compiler error"):
                compose_stage(["docker", "compose"], {}, Path(output) / "build.log", ["build"],
                              "Сбой сборки", 10, retry_registry=True)
            self.assertEqual(run.call_count, 1)


if __name__ == "__main__":
    unittest.main()
