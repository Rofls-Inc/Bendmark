#pragma once

#include "sender.hpp"

#include <cstdint>
#include <vector>

struct StepConfig {
    double target_rps = 0.0;
    double duration_seconds = 0.0;
};

struct RequestSample {
    std::int64_t scheduled_us, started_us, finished_us;
    long http_code;
    bool timed_out;
};

struct StepResult {
    int index = 0;
    double target_rps = 0.0;
    double duration_seconds = 0.0;
    long long request_count = 0;
    double throughput_rps = 0.0;
    double latency_p50_ms = 0.0;
    double latency_p90_ms = 0.0;
    double latency_p99_ms = 0.0;
    long long error_count = 0;
    double error_rate_percent = 0.0;
    long long skipped_count = 0;
    long long successful_completed_in_step = 0;
    std::int64_t load_started_unix_us = 0;
    std::int64_t load_ended_unix_us = 0;
    std::vector<RequestSample> samples;
};

struct RunResult {
    // Exact percentiles need only latency values, not an object and error text per request.
    std::vector<long> latencies_us;
    long long error_count = 0;
    long long skipped = 0;
    long long successful_completed_in_step = 0;
    std::int64_t load_started_unix_us = 0;
    std::int64_t load_ended_unix_us = 0;
    std::vector<RequestSample> samples;
};

double percentile_ms(const std::vector<long>& sorted_us, int p_permille);

StepResult compute_step_result(int index, const StepConfig& step, RunResult run);
