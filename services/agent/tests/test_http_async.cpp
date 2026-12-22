#include "http_test_server.hpp"
#include "load_agent.hpp"
#include "test_util.hpp"

#include <curl/curl.h>
#include <atomic>
#include <chrono>
#include <thread>

namespace {
using namespace std::chrono;

ScenarioConfig scenario(HttpTestServer& server, const std::string& path, int capacity, long timeout = 1000) {
    ScenarioConfig opt;
    opt.request.url = server.url(path);
    opt.concurrency_override = capacity;
    opt.timeout_ms = timeout;
    return opt;
}

void test_connection_reuse() {
    HttpTestServer server;
    auto opt = scenario(server, "/keepalive", 1);
    opt.request.method = "POST";
    opt.request.headers = {{"X-Trace", "async"}};
    opt.request.body = "test-body";
    std::atomic<bool> stop{false};
    opt.steps = {{20, 0.3}, {25, 0.2}};
    LiveMetrics live;
    opt.live = &live;
    auto results = run_scenario(opt, make_http_sender(), stop, {});
    test::expect_eq_long(results.size(), 2, "both async steps complete");
    if (results.size() != 2) return;
    const auto* result = &results.front();
    test::expect_eq_long(result->request_count, 6, "six planned requests");
    test::expect_eq_long(results[1].request_count, 5, "five planned requests in second step");
    test::expect_eq_long(result->skipped_count + results[1].skipped_count, 0, "no skipped ticks");
    test::expect_eq_long(result->error_count + results[1].error_count, 0, "no errors");
    test::expect_eq_long(server.connections(), 1, "one persistent connection reused across steps");
    test::expect_eq_long(live.step.load(), 2, "live telemetry tracks current step");
    test::expect_eq_long(live.completed.load(), 5, "live telemetry tracks completed attempts");
    test::expect_eq_long(live.active.load(), 0, "all live slots released");
    for (const auto& req : server.requests()) {
        test::expect(req.method == "POST" && req.body == "test-body" &&
                     req.header("X-Trace") == std::optional<std::string>("async"), "request preserved");
    }
    test::expect_eq_double(result->throughput_rps, 20, 1e-8, "throughput uses planned window");
}

void test_concurrent_transfers() {
    HttpTestServer server;
    auto opt = scenario(server, "/ok", 8);
    std::atomic<bool> stop{false};
    auto sender = make_http_sender();
    auto transport = sender->make_async(opt.request, opt.timeout_ms, 8, stop);
    const auto now = SendClock::now();
    for (int i = 0; i < 8; ++i) transport->submit(now);
    test::expect_eq_long(transport->active(), 8, "eight transfers admitted without waiting for responses");
    int count = 0;
    const auto deadline = now + seconds(3);
    while (transport->active() && SendClock::now() < deadline) {
        transport->advance([&](CompletedAttempt attempt) {
            ++count;
            test::expect(attempt.outcome.success, "concurrent HTTP attempt succeeded");
            test::expect(attempt.scheduled <= attempt.started && attempt.started <= attempt.finished,
                         "attempt timestamps are ordered");
        });
        if (transport->active()) transport->wait(20);
    }
    test::expect_eq_long(count, 8, "all admitted transfers complete");
}

void test_timeout_skips_and_error_metrics() {
    HttpTestServer server;
    auto opt = scenario(server, "/slow", 1, 60);
    std::atomic<bool> stop{false};
    auto r = run_step(opt.request, {50, 0.2}, 1, opt, make_http_sender(), stop);
    test::expect(r.has_value(), "step with timeouts completes");
    if (!r) return;
    test::expect(r->skipped_count > 0, "capacity exhausted skips ticks");
    test::expect_eq_long(r->request_count + r->skipped_count, 10, "all ticks accounted for");
    test::expect_eq_long(r->error_count, r->request_count, "timeouts count as completed errors");
    test::expect(r->latency_p50_ms >= 50, "timeout includes elapsed latency");
    test::expect_eq_double(r->throughput_rps, r->request_count / 0.2, 1e-8, "skips excluded from throughput");
    bool timed_out = false;
    for (const auto& sample : r->samples) timed_out |= sample.timed_out;
    test::expect(timed_out, "timeout recorded in samples");
}

void test_http_error_and_late_success() {
    HttpTestServer server;
    std::atomic<bool> stop{false};
    auto opt = scenario(server, "/error", 1);
    auto sender = make_http_sender();
    auto error = run_step(opt.request, {5, 0.1}, 1, opt, sender, stop);
    test::expect(error && error->request_count == 1 && error->error_count == 1,
                 "503 counts as a completed error");
    opt.request.url = server.url("/slow");
    auto late = run_step(opt.request, {5, 0.1}, 2, opt, sender, stop);
    test::expect(late && late->request_count == 1 && late->error_count == 0 &&
                 late->successful_completed_in_step == 0, "late success excluded only from in-window successes");
}

void test_cancel_during_drain_and_idle() {
    HttpTestServer server;
    auto opt = scenario(server, "/slow", 1);
    std::atomic<bool> stop{false};
    auto t = SendClock::now();
    auto r = run_step(opt.request, {1, 0.02}, 1, opt, make_http_sender(), stop,
                      [&] { return SendClock::now() - t >= milliseconds(60); });
    test::expect(!r && stop.load(), "deadline during drain suppresses partial step");
    test::expect(SendClock::now() - t < milliseconds(160), "pending request cancelled without waiting for response");
    stop.store(false);
    opt.request.url = server.url("/ok");
    t = SendClock::now();
    r = run_step(opt.request, {0.1, 10}, 1, opt, make_http_sender(), stop,
                 [&] { return SendClock::now() - t >= milliseconds(60); });
    test::expect(!r && stop.load(), "deadline at low RPS suppresses partial step");
    test::expect(SendClock::now() - t < milliseconds(250), "low-RPS cancellation is responsive");
}
}

int main() {
    curl_global_init(CURL_GLOBAL_DEFAULT);
    test_connection_reuse();
    test_concurrent_transfers();
    test_timeout_skips_and_error_metrics();
    test_http_error_and_late_success();
    test_cancel_during_drain_and_idle();
    curl_global_cleanup();
    return test::finish("test_http_async");
}
