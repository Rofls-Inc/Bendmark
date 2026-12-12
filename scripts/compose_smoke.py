"""Сквозной прогон по поднятому Compose-стенду. Только стандартная библиотека Python."""

import argparse
import json
import sys
import time
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import UUID


class SmokeError(Exception):
    pass


def request_json(base_url, method, path, deadline, *, payload=None, expected_status=200):
    url = base_url.rstrip("/") + path
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise SmokeError(f"Smoke timeout expired before {method} {url}")

    request = Request(
        url,
        data=json.dumps(payload).encode("utf-8") if payload is not None else None,
        headers={"Content-Type": "application/json"},
        method=method,
    )
    try:
        try:
            response = urlopen(request, timeout=min(5, remaining))
        except HTTPError as error:
            response = error
        with response:
            status = response.code
            body = response.read().decode("utf-8")
    except (URLError, OSError) as error:
        raise SmokeError(f"{method} {url}: {error}") from error

    require(status == expected_status, f"{method} {url}: expected HTTP {expected_status}, got {status}: {body}")
    try:
        data = json.loads(body)
    except ValueError as error:
        raise SmokeError(f"{method} {url}: response is not JSON: {body}") from error
    require(isinstance(data, dict), f"{method} {url}: expected a JSON object, got {body}")
    return data


def require(condition, message):
    if not condition:
        raise SmokeError(message)


def wait_for_analysis(base_url, run_id, deadline, *, allow_failed_run=False, checkpoint=None):
    previous = None
    while True:
        if checkpoint:
            checkpoint()
        run = request_json(base_url, "GET", f"/runs/{run_id}", deadline)
        status = run.get("status")
        analysis = run.get("analysis") or {}
        analysis_status = analysis.get("status")
        progress = (status, len(run.get("steps", [])), analysis_status)
        if progress != previous:
            print(f"  run={run_id}: status={status}, steps={progress[1]}, analysis={analysis_status}", flush=True)
            previous = progress

        if allow_failed_run and status in {"failed", "aborted"}:
            return run
        require(status in {"created", "running", "completed"}, f"Run did not complete successfully: {json.dumps(run)}")
        if status == "completed" and analysis_status not in {None, "pending"}:
            require(allow_failed_run or analysis_status in {"found", "not_found"}, f"Analysis failed: {json.dumps(run)}")
            return run
        remaining = deadline - time.monotonic()
        require(remaining > 0, f"Timed out waiting for run and analysis: {json.dumps(run)}")
        time.sleep(min(0.25, remaining))


def check_emulator_report(analysis, steps, emulator_mode, expected_limit_rps):
    diagnosis = analysis.get("diagnosis") or {}
    if emulator_mode == "healthy":
        require(
            analysis.get("status") == "not_found"
            and diagnosis.get("status") == "no_limit"
            and analysis.get("limit_rps") == steps[-1]["target_rps"]
            and analysis.get("failed_step_index") is None,
            f"Healthy emulator should report no limit through the last step: {analysis}",
        )
        return

    expected_cause = "saturation" if emulator_mode == "saturation" else "rejecting"
    require(
        analysis.get("status") == "found"
        and analysis.get("limit_confirmed") is True
        and diagnosis.get("status") == "diagnosed"
        and diagnosis.get("cause") == expected_cause,
        f"{emulator_mode} emulator should report a confirmed limit with cause {expected_cause}: {analysis}",
    )
    limit = analysis.get("limit_rps")
    require(
        type(limit) in (int, float) and abs(limit - expected_limit_rps) <= expected_limit_rps * 0.15,
        f"Expected a limit within 15% of {expected_limit_rps:g} RPS: {analysis}",
    )
    failed_index = analysis.get("failed_step_index")
    require(
        type(failed_index) is int
        and 3 <= failed_index < len(steps)
        and limit == steps[failed_index - 2]["target_rps"],
        f"Expected a limit at the last good step followed by two failure steps: {analysis}",
    )
    if emulator_mode == "saturation":
        evidence = diagnosis.get("evidence", [])
        for index in (failed_index, failed_index + 1):
            require(any(f"ступени {index - 1} → {index}" in line and "completed_total" in line for line in evidence),
                    f"Expected a measured processing rate for step {index}: {diagnosis}")
            for measurement in ("пул заполнен", "очеред"):
                require(any(f"Телеметрия, ступень {index}:" in line and measurement in line for line in evidence),
                        f"Expected {measurement} measurement for step {index}: {diagnosis}")

    for step in steps[failed_index - 1:failed_index + 1]:
        errors = step.get("errors", {}).get("count")
        require(
            type(errors) is int and 0 < errors < step["request_count"],
            f"Expected both successful and rejected requests on the failure and confirmation steps: {step}",
        )


def check_run_telemetry(run, run_id):
    telemetry = run.get("telemetry") or {}
    samples = telemetry.get("snapshots")
    require(
        isinstance(samples, list) and len(samples) >= 2,
        f"Run {run_id}: expected at least two saved telemetry snapshots: {telemetry}",
    )
    require(
        telemetry.get("status") in {"complete", "partial"},
        f"Run {run_id}: unexpected telemetry status={telemetry.get('status')} with saved snapshots",
    )

    busy_workers = []
    rejected_totals = []
    for sample in samples:
        require(sample.get("run_id") == run_id, f"Run {run_id}: telemetry snapshot belongs to another run: {sample}")
        snapshot = sample.get("snapshot") or {}
        busy = snapshot.get("workers_busy")
        rejected = snapshot.get("rejected_total")
        require(type(busy) is int and busy >= 0, f"Run {run_id}: invalid workers_busy: {sample}")
        require(type(rejected) is int and rejected >= 0, f"Run {run_id}: invalid rejected_total: {sample}")
        busy_workers.append(busy)
        rejected_totals.append(rejected)

    min_busy, max_busy = min(busy_workers), max(busy_workers)
    require(min_busy < max_busy, f"Run {run_id}: workers_busy did not change: {busy_workers}")
    require(
        rejected_totals[-1] > rejected_totals[0],
        f"Run {run_id}: rejected_total did not increase: {rejected_totals}",
    )
    print(
        f"  telemetry: {len(samples)} snapshots for run={run_id}, workers_busy={min_busy}..{max_busy}, "
        f"rejected_total={rejected_totals[0]} -> {rejected_totals[-1]}",
        flush=True,
    )


def check_run(base_url, scenario, deadline, *, emulator_mode=None, expected_limit_rps=None, check_telemetry=False):
    print(f"Checking {base_url}", flush=True)
    created = request_json(base_url, "POST", "/runs", deadline, payload=scenario, expected_status=201)
    run_id = created.get("id")
    try:
        UUID(str(run_id))
    except ValueError as error:
        raise SmokeError(f"POST /runs returned an invalid id: {json.dumps(created)}") from error

    run = wait_for_analysis(base_url, run_id, deadline)
    steps = run.get("steps", [])
    planned = scenario["steps"]
    require(len(steps) == len(planned), f"Expected {len(planned)} steps, got {json.dumps(run)}")
    for index, (step, target) in enumerate(zip(steps, planned), start=1):
        require(step.get("index") == index, f"Unexpected step index: {step}")
        require(step.get("target_rps") == target["target_rps"], f"Unexpected target RPS: {step}")
        require(step.get("duration_seconds") == target["duration_seconds"], f"Unexpected step duration: {step}")
        require(step.get("request_count", 0) > 0, f"Step has no completed requests: {step}")
        require(step.get("skipped_count") == 0, f"Agent skipped requests: {step}")
        if emulator_mode not in {"reject", "saturation"}:
            require(step.get("errors", {}).get("count") == 0, f"Unexpected request errors: {step}")

    analysis = run["analysis"]
    require(analysis.get("analyzed_steps") == len(planned), f"Analysis did not cover all steps: {json.dumps(run)}")
    if emulator_mode:
        check_emulator_report(analysis, steps, emulator_mode, expected_limit_rps)
    if check_telemetry:
        check_run_telemetry(run, run_id)

    result = request_json(base_url, "GET", f"/runs/{run_id}/result", deadline)
    require(result.get("status") == "completed", f"Unexpected exported status: {result}")
    require(result.get("scenario_name") == scenario["name"], f"Unexpected exported scenario: {result}")
    require(result.get("steps") == steps, f"Exported steps differ from the run: {result}")
    request_json(base_url, "POST", f"/runs/{run_id}/stop", deadline, expected_status=409)
    print(f"  OK: {len(steps)} steps, analysis={analysis['status']}, result=200, stop=409", flush=True)
    if emulator_mode:
        print(f"  {emulator_mode}: limit_rps={analysis['limit_rps']}, diagnosis={analysis['diagnosis']}", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-url", nargs="+", default=["http://localhost:5080", "http://localhost:5173/api"])
    parser.add_argument("--scenario", type=Path, default=Path(__file__).resolve().parents[1] / "testdata/scenarios/smoke.json")
    parser.add_argument("--timeout", type=int, default=45, help="Общий срок всех проверок, в секундах (по умолчанию 45)")
    parser.add_argument("--emulator-mode", choices=("healthy", "reject", "saturation"))
    parser.add_argument("--expected-limit-rps", type=float, help="Расчётный предел для режимов reject и saturation")
    parser.add_argument("--check-telemetry", action="store_true", help="Проверить снимки после прогона в режиме reject")
    args = parser.parse_args()
    if args.timeout <= 0:
        parser.error("--timeout must be positive")
    if args.emulator_mode in {"reject", "saturation"}:
        if args.expected_limit_rps is None or not 0 < args.expected_limit_rps < float("inf"):
            parser.error(f"{args.emulator_mode} requires a positive finite --expected-limit-rps")
    elif args.expected_limit_rps is not None:
        parser.error("--expected-limit-rps requires --emulator-mode reject or saturation")
    if args.check_telemetry and args.emulator_mode != "reject":
        parser.error("--check-telemetry requires --emulator-mode reject")

    started = time.monotonic()
    try:
        scenario = json.loads(args.scenario.read_text(encoding="utf-8"))
        for base_url in args.base_url:
            check_run(
                base_url, scenario, started + args.timeout,
                emulator_mode=args.emulator_mode, expected_limit_rps=args.expected_limit_rps,
                check_telemetry=args.check_telemetry,
            )
    except (SmokeError, OSError, ValueError) as error:
        print(f"ERROR: {error}", file=sys.stderr)
        return 1
    print(f"Compose smoke passed in {time.monotonic() - started:.1f}s", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
