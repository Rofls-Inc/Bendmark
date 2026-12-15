import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from check_revision import measure
from performance_gate import compare, main, markdown
from regression_profiles import PROJECTS


def revision(p99, status="normal"):
    return dict(p99_ms=p99, status=status, commit="123456789abc", threshold_ms=1000,
                margin_ms=100, target_rps=30, samples_ms=[p99] * 3)


class PerformanceGateTests(unittest.TestCase):
    def test_ci_writes_summary_and_machine_readable_verdict(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            summary = root / "summary.txt"
            with (patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(summary)}),
                  patch("sys.argv", ["gate", "--output-dir", name, "--", "base", "head"]),
                  patch("performance_gate.resolve_commit", side_effect=["a", "b"]),
                  patch("performance_gate.verify_revision", side_effect=[revision(50), revision(52)])):
                self.assertEqual(main(), 0)
            self.assertIn("+4.0%", summary.read_text(encoding="utf-8"))
            report = next(root.glob("comparison-*/comparison.json"))
            self.assertEqual(json.loads(report.read_text(encoding="utf-8"))["status"], "passed")

    def test_requires_both_relative_and_absolute_growth(self):
        for before, after in [(10, 25), (500, 530), (100, 100), (100, 50)]:
            with self.subTest(before=before, after=after):
                self.assertEqual(compare(revision(before), revision(after))["status"], "passed")
        self.assertEqual(compare(revision(80), revision(100))["status"], "regression")

    def test_crossing_budget_even_if_growth_is_below_25_percent(self):
        result = compare(revision(899), revision(1101, "slowdown"))
        self.assertTrue(result["crossed_threshold"])
        self.assertEqual(result["status"], "regression")

    def test_missing_data_does_not_pass_or_report_a_regression(self):
        base, candidate = revision(52), revision(None, "insufficient_data")
        candidate["samples_ms"] = []
        for a, b in [(base, candidate), (candidate, base)]:
            verdict = compare(a, b)
            self.assertEqual(verdict["status"], "insufficient_data")
            self.assertIn("Недостаточно данных", markdown(dict(
                project="emulator", scenario="work", base=a, candidate=b, **verdict)))

    def test_summary_has_delta_even_when_baseline_is_zero(self):
        base, candidate = revision(0), revision(25)
        self.assertIn("+25.00", markdown(dict(project="emulator", scenario="work",
                                               base=base, candidate=candidate, **compare(base, candidate))))

    def run_measurement(self, values, repeat=True):
        scenario = PROJECTS["emulator"].scenarios["work"]
        runs = [dict(status="completed", analysis={"status": "not_found"}, steps=[
            dict(step, index=index, request_count=10, skipped_count=0, errors={"count": 0},
                 latency_ms={"p99": value})
            for index, step in enumerate(scenario.payload["steps"], 1)
        ]) for value in values]
        result = {"reports": []}
        with tempfile.TemporaryDirectory() as output, patch("check_revision.collect_run", side_effect=runs):
            measure("api", scenario, "sha", Path(output), result, None, repeat_all=repeat)
        return result

    def test_one_outlier_does_not_decide_the_result(self):
        result = self.run_measurement([50, 51, 3000])
        self.assertEqual(result["status"], "normal")
        self.assertEqual(result["p99_ms"], 51)
        self.assertEqual(len(result["reports"]), 3)

    def test_ambiguous_measurement_blocks_comparison(self):
        self.assertEqual(self.run_measurement([50, 1000])["status"], "insufficient_data")

    def test_bisect_still_retries_only_inconclusive_results(self):
        result = self.run_measurement([1000, 51], repeat=False)
        self.assertEqual(result["status"], "normal")
        self.assertEqual(len(result["reports"]), 2)
