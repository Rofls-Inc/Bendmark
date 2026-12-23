#include "load_agent.hpp"

#include <algorithm>
#include <charconv>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <deque>
#include <fstream>
#include <iostream>
#include <mutex>
#include <limits>
#include <stdexcept>
#include <thread>
#include <utility>
#include <vector>

double percentile_ms(const std::vector<long>& sorted_us, int p_permille) {
    if (sorted_us.empty()) return 0.0;
    size_t n = sorted_us.size();

    size_t rank = (static_cast<size_t>(p_permille) * n + 999) / 1000;
    if (rank == 0) rank = 1;
    size_t idx = rank - 1;

    return sorted_us[idx] / 1000.0;
}

StepResult compute_step_result(int index, const StepConfig& step, RunResult run) {
    StepResult s;
    s.index = index;
    s.target_rps = step.target_rps;
    s.duration_seconds = step.duration_seconds;
    s.skipped_count = run.skipped;
    s.successful_completed_in_step = run.successful_completed_in_step;
    s.load_started_unix_us = run.load_started_unix_us;
    s.load_ended_unix_us = run.load_ended_unix_us;
    s.samples = std::move(run.samples);

    auto& latencies = run.latencies_us;
    s.request_count = static_cast<long long>(latencies.size());
    s.error_count = run.error_count;

    s.throughput_rps = step.duration_seconds > 0
        ? static_cast<double>(s.request_count) / step.duration_seconds
        : 0.0;

    if (s.request_count > 0) {
        s.error_rate_percent =
            100.0 * static_cast<double>(s.error_count) / static_cast<double>(s.request_count);
    }

    if (!latencies.empty()) {
        // Exact nearest-rank percentiles without sorting the entire step.
        const auto select = [&](int p) {
            const auto idx = (static_cast<size_t>(p) * latencies.size() + 999) / 1000 - 1;
            auto nth = latencies.begin() + idx;
            std::nth_element(latencies.begin(), nth, latencies.end());
            return *nth / 1000.0;
        };
        s.latency_p50_ms = select(500);
        s.latency_p90_ms = select(900);
        s.latency_p99_ms = select(990);
    }

    return s;
}

namespace {

void write_double(std::ostream& os, double v, int precision = 2) {
    char fmt[16];
    std::snprintf(fmt, sizeof(fmt), "%%.%df", precision);

    char buf[64];
    std::snprintf(buf, sizeof(buf), fmt, v);

    std::string s(buf);
    if (s.find('.') != std::string::npos) {
        while (!s.empty() && s.back() == '0') s.pop_back();
        if (!s.empty() && s.back() == '.') s.pop_back();
    }
    os << s;
}

void write_double_exact(std::ostream& os, double v) {
    char buf[64];
    auto res = std::to_chars(buf, buf + sizeof(buf), v);
    if (res.ec == std::errc()) {
        os.write(buf, res.ptr - buf);
    } else {
        char fallback[64];
        std::snprintf(fallback, sizeof(fallback), "%.17g", v);
        os << fallback;
    }
}

void write_json_string(std::ostream& os, const std::string& s) {
    os << '"';
    for (unsigned char c : s) {
        switch (c) {
            case '"':  os << "\\\""; break;
            case '\\': os << "\\\\"; break;
            case '\b': os << "\\b";  break;
            case '\f': os << "\\f";  break;
            case '\n': os << "\\n";  break;
            case '\r': os << "\\r";  break;
            case '\t': os << "\\t";  break;
            default:
                if (c < 0x20) {
                    char buf[8];
                    std::snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned>(c));
                    os << buf;
                } else {
                    os << static_cast<char>(c);
                }
                break;
        }
    }
    os << '"';
}

RunResult run_async_step(const StepConfig& step, int concurrency,
                         AsyncSender& transport, std::atomic<bool>& stop,
                         const CancelCheck& external_cancel, LiveMetrics* live) {
    using namespace std::chrono;
    RunResult out;
    constexpr std::size_t slots = 128;
    std::vector<RequestSample> samples(slots, RequestSample{-1, 0, 0, 0, false});
    const auto start = SendClock::now();
    const auto requested_duration = std::chrono::duration<double>(step.duration_seconds);
    if (requested_duration >= std::chrono::duration<double>(SendClock::time_point::max() - start))
        throw std::runtime_error("step duration exceeds clock range");
    const auto duration = duration_cast<SendClock::duration>(requested_duration);
    const double tick_count = std::ceil(step.duration_seconds * step.target_rps);
    if (!std::isfinite(tick_count) || tick_count >= static_cast<double>(std::numeric_limits<long long>::max()))
        throw std::runtime_error("step has too many planned requests");
    const auto total = static_cast<long long>(tick_count);
    const auto end = start + duration;
    out.load_started_unix_us = duration_cast<microseconds>(system_clock::now().time_since_epoch()).count();
    const auto offset = [&](SendClock::time_point t) {
        return duration_cast<microseconds>(t - start).count();
    };
    const auto record = [&](CompletedAttempt attempt) {
        const auto& result = attempt.outcome;
        if (result.success && attempt.finished <= end) ++out.successful_completed_in_step;
        const auto latency = offset(attempt.finished) - offset(attempt.scheduled);
        const auto slot = std::min<std::size_t>(slots - 1,
            std::chrono::duration<double>(attempt.scheduled - start).count() / step.duration_seconds * slots);
        auto& sample = samples[slot];
        if (sample.scheduled_us < 0 || latency > sample.finished_us - sample.scheduled_us) {
            sample = {offset(attempt.scheduled), offset(attempt.started), offset(attempt.finished),
                      result.http_code, result.timed_out};
        }
        out.latencies_us.push_back(static_cast<long>(latency));
        if (!result.success) ++out.error_count;
        if (live) { live->completed.store(out.latencies_us.size()); live->errors.store(out.error_count); }
    };
    const auto scheduled_at = [&](long long tick) {
        return start + duration_cast<SendClock::duration>(std::chrono::duration<double>(tick / step.target_rps));
    };
    long long next = 0;
    // The timer is independent of responses. Only admitted ticks occupy a slot.
    // An overloaded generator skips ticks rather than creating an unbounded queue.
    while (true) {
        if (stop.load() || (external_cancel && external_cancel())) {
            stop.store(true);
            break;
        }
        transport.advance(record);
        if (live) live->active.store(transport.active());
        auto now = SendClock::now();
        if (now >= end) {
            out.skipped += total - next;
            next = total;
            if (live) live->skipped.store(out.skipped);
            if (transport.active() == 0) break;
        } else if (next < total && scheduled_at(next) <= now) {
            const double elapsed = std::chrono::duration<double>(now - start).count();
            // Count overdue ticks in bulk; do not loop through skipped requests.
            const auto due = static_cast<long long>(std::min(tick_count,
                std::floor(elapsed * step.target_rps) + 1.0));
            const auto until = std::min(total, std::max(next + 1, due));
            while (next < until && transport.active() < static_cast<std::size_t>(concurrency)) {
                if (stop.load() || SendClock::now() >= end) break;
                transport.submit(scheduled_at(next++));
            }
            out.skipped += until - next;
            next = until;
            if (live) { live->active.store(transport.active()); live->skipped.store(out.skipped); }
            // Start the newly added transfers without an artificial polling delay.
            continue;
        }
        // Bounded wait also makes Stop/deadline responsive at very low rates
        // and while draining transfers after the last scheduled tick.
        const auto wake = next < total ? std::min(scheduled_at(next), end) :
            (now < end ? end : now + milliseconds(20));
        const auto delay = std::min(wake - now, duration_cast<SendClock::duration>(milliseconds(20)));
        if (delay > SendClock::duration::zero()) {
            if (transport.active() == 0) std::this_thread::sleep_for(delay);
            else transport.wait(static_cast<int>(ceil<milliseconds>(delay).count()));
        }
    }
    if (external_cancel && external_cancel()) stop.store(true);
    out.load_ended_unix_us = out.load_started_unix_us + offset(std::min(SendClock::now(), end));
    for (const auto& sample : samples)
        if (sample.scheduled_us >= 0) out.samples.push_back(sample);
    return out;
}

RunResult run_one_step(const HttpRequest& request,
                       const StepConfig& step,
                       const ScenarioConfig& opt,
                       std::shared_ptr<Sender> sender,
                       std::atomic<bool>& stop,
                       const CancelCheck& external_cancel) {
    RunResult out;
    std::mutex results_mtx;
    std::mutex work_mtx;
    std::condition_variable work_cv;

    std::deque<std::chrono::steady_clock::time_point> ready;
    std::vector<std::thread> workers;
    int outstanding = 0;
    bool stopping = false;
    std::chrono::steady_clock::time_point start_time, end_time;
    // Keep the longest request in each equal interval of planned send times.
    constexpr std::size_t slots = 128;
    std::vector<RequestSample> samples(slots, RequestSample{-1, 0, 0, 0, false});
    const auto offset = [&](auto t) {
        return std::chrono::duration_cast<std::chrono::microseconds>(t - start_time).count();
    };

    const int concurrency = compute_workers(step, opt);

    try {
        workers.reserve(static_cast<size_t>(concurrency));
        for (int i = 0; i < concurrency; ++i) {
            workers.emplace_back([&, timeout = opt.timeout_ms, sender] {
                while (true) {
                    std::chrono::steady_clock::time_point scheduled_at;
                    {
                        std::unique_lock<std::mutex> lk(work_mtx);
                        work_cv.wait(lk, [&] { return !ready.empty() || stopping; });
                        if (ready.empty()) return;
                        scheduled_at = ready.front();
                        ready.pop_front();
                    }

                    const auto started = std::chrono::steady_clock::now();
                    SendOutcome outcome = sender->send(request, timeout, stop);
                    auto end = std::chrono::steady_clock::now();

                    const auto latency_us = std::chrono::duration_cast<std::chrono::microseconds>(
                        end - scheduled_at).count();

                    {
                        std::lock_guard<std::mutex> lk(results_mtx);
                        if (outcome.success && end <= end_time) {
                            ++out.successful_completed_in_step;
                        }
                        const auto slot = std::min<std::size_t>(slots - 1,
                            std::chrono::duration<double>(scheduled_at - start_time).count()
                                / step.duration_seconds * slots);
                        auto& sample = samples[slot];
                        if (sample.scheduled_us < 0 ||
                            offset(end) - offset(scheduled_at) > sample.finished_us - sample.scheduled_us) {
                            sample = {offset(scheduled_at), offset(started), offset(end),
                                      outcome.http_code, outcome.timed_out};
                        }
                        out.latencies_us.push_back(latency_us);
                        if (!outcome.success) ++out.error_count;
                    }
                    {
                        std::lock_guard<std::mutex> lk(work_mtx);
                        --outstanding;
                    }
                }
            });
        }
    } catch (const std::system_error& e) {
        {
            std::lock_guard<std::mutex> lk(work_mtx);
            stopping = true;
        }
        work_cv.notify_all();
        for (auto& w : workers) {
            if (w.joinable()) w.join();
        }
        throw std::runtime_error(
            "failed to create worker thread (" + std::to_string(workers.size() + 1)
            + " of " + std::to_string(concurrency) + "): " + e.what());
    }

    const auto interval = std::chrono::duration<double>(1.0 / step.target_rps);
    start_time = std::chrono::steady_clock::now();
    const auto utc_start = std::chrono::system_clock::now();
    out.load_started_unix_us = std::chrono::duration_cast<std::chrono::microseconds>(
        utc_start.time_since_epoch()).count();
    const auto duration = std::chrono::duration<double>(step.duration_seconds);
    // Workers read this only after taking a tick queued under work_mtx.
    end_time = start_time + std::chrono::duration_cast<std::chrono::steady_clock::duration>(duration);
    auto next_tick = start_time;

    while (next_tick < end_time) {
        if (stop.load()) break;
        if (external_cancel && external_cancel()) {
            stop.store(true);
            break;
        }

        std::this_thread::sleep_until(next_tick);

        bool queued = false;
        {
            std::lock_guard<std::mutex> lk(work_mtx);
            if (outstanding >= concurrency) {
                ++out.skipped;
            } else {
                ++outstanding;
                ready.push_back(next_tick);
                queued = true;
            }
        }
        if (queued) work_cv.notify_one();

        next_tick += std::chrono::duration_cast<std::chrono::steady_clock::duration>(interval);
    }

    const auto scheduling_end = std::min(std::chrono::steady_clock::now(), end_time);
    out.load_ended_unix_us = out.load_started_unix_us +
        std::chrono::duration_cast<std::chrono::microseconds>(scheduling_end - start_time).count();

    {
        std::lock_guard<std::mutex> lk(work_mtx);
        stopping = true;
    }
    work_cv.notify_all();
    for (auto& w : workers) w.join();
    for (const auto& sample : samples)
        if (sample.scheduled_us >= 0) out.samples.push_back(sample);

    return out;
}

} // namespace

int compute_workers(const StepConfig& step, const ScenarioConfig& opt) {
    if (opt.concurrency_override > 0) {
        return opt.concurrency_override;
    }

    double timeout_sec = static_cast<double>(opt.timeout_ms) / 1000.0;
    double need = std::ceil(step.target_rps * timeout_sec) + 1.0;

    if (need < 1.0) need = 1.0;
    if (need > static_cast<double>(opt.max_concurrency)) {
        need = static_cast<double>(opt.max_concurrency);
    }

    return static_cast<int>(need);
}

std::optional<StepResult> run_step(const HttpRequest& request,
                                   const StepConfig& step,
                                   int index,
                                   const ScenarioConfig& opt,
                                   std::shared_ptr<Sender> sender,
                                   std::atomic<bool>& stop,
                                   const CancelCheck& external_cancel) {
    const int concurrency = compute_workers(step, opt);
    if (opt.live) opt.live->begin(index, concurrency);
    auto transport = sender->make_async(request, opt.timeout_ms, concurrency, stop);
    RunResult run = transport
        ? run_async_step(step, concurrency, *transport, stop, external_cancel, opt.live)
        : run_one_step(request, step, opt, sender, stop, external_cancel);

    if (stop.load()) {
        return std::nullopt;
    }

    return compute_step_result(index, step, std::move(run));
}

std::vector<StepResult> run_scenario(const ScenarioConfig& sc,
                                     std::shared_ptr<Sender> sender,
                                     std::atomic<bool>& stop,
                                     const StepCallback& on_step,
                                     const CancelCheck& external_cancel) {
    std::vector<StepResult> results;
    results.reserve(sc.steps.size());

    if (sc.steps.empty() || stop.load()) return results;
    int max_slots = 1;
    for (const auto& step : sc.steps) max_slots = std::max(max_slots, compute_workers(step, sc));
    // Keep the connection cache warm across steps of the same scenario. Each
    // scenario owns its own multi handle; the scheduler still applies the per-step cap.
    auto transport = sender->make_async(sc.request, sc.timeout_ms, max_slots, stop);
    for (size_t i = 0; i < sc.steps.size(); ++i) {
        if (stop.load()) break;
        const auto& step = sc.steps[i];
        std::optional<StepResult> r;
        if (transport) {
            const int slots = compute_workers(step, sc);
            if (sc.live) sc.live->begin(static_cast<unsigned>(i + 1), slots);
            auto run = run_async_step(step, slots, *transport, stop, external_cancel, sc.live);
            if (stop.load()) break;
            r = compute_step_result(static_cast<int>(i + 1), step, std::move(run));
        } else {
            auto run = run_one_step(sc.request, step, sc, sender, stop, external_cancel);
            if (stop.load()) break;
            r = compute_step_result(static_cast<int>(i + 1), step, std::move(run));
        }
        if (!r) break;
        if (on_step) on_step(*r);
        results.push_back(std::move(*r));
    }

    return results;
}

bool write_result_json(const std::string& path, const ScenarioResult& result) {
    std::ofstream file;
    std::ostream* out = nullptr;

    if (path == "-") {
        out = &std::cout;
    } else {
        file.open(path);
        if (!file) return false;
        out = &file;
    }

    *out << "{\n";
    *out << "  \"scenario_name\": ";
    write_json_string(*out, result.scenario_name);
    *out << ",\n";
    *out << "  \"status\": ";
    write_json_string(*out, result.status);
    *out << ",\n";
    *out << "  \"steps\": [\n";

    for (size_t i = 0; i < result.steps.size(); ++i) {
        const auto& s = result.steps[i];

        *out << "    {\n";
        *out << "      \"index\": " << s.index << ",\n";
        *out << "      \"target_rps\": ";
        write_double_exact(*out, s.target_rps);
        *out << ",\n";
        *out << "      \"duration_seconds\": ";
        write_double_exact(*out, s.duration_seconds);
        *out << ",\n";
        *out << "      \"request_count\": " << s.request_count << ",\n";
        *out << "      \"throughput_rps\": ";
        write_double(*out, s.throughput_rps);
        *out << ",\n";
        *out << "      \"latency_ms\": { "
             << "\"p50\": "; write_double(*out, s.latency_p50_ms, 3);
        *out << ", \"p90\": "; write_double(*out, s.latency_p90_ms, 3);
        *out << ", \"p99\": "; write_double(*out, s.latency_p99_ms, 3);
        *out << " },\n";
        *out << "      \"errors\": { "
             << "\"count\": " << s.error_count
             << ", \"rate_percent\": "; write_double(*out, s.error_rate_percent, 1);
        *out << " },\n";
        *out << "      \"skipped_count\": " << s.skipped_count << ",\n";
        *out << "      \"successful_completed_in_step\": "
             << s.successful_completed_in_step << ",\n";
        *out << "      \"successful_rps_in_step\": ";
        write_double_exact(*out, s.duration_seconds > 0
            ? s.successful_completed_in_step / s.duration_seconds : 0.0);
        if (s.load_ended_unix_us > s.load_started_unix_us) {
            *out << ",\n      \"load_started_unix_us\": " << s.load_started_unix_us;
            *out << ",\n      \"load_ended_unix_us\": " << s.load_ended_unix_us;
        }
        *out << "\n";
        *out << "    }";
        if (i + 1 < result.steps.size()) *out << ",";
        *out << "\n";
    }

    *out << "  ]\n";
    *out << "}\n";

    return static_cast<bool>(*out);
}
