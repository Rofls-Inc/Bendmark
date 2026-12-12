import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from check_revision import assess_run
from find_regression import run_search
from regression_profiles import PROJECTS


class RegressionTests(unittest.TestCase):
    def setUp(self):
        self.project = PROJECTS["abstock"]
        self.scenario = self.project.scenarios["homepage"]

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


if __name__ == "__main__":
    unittest.main()
