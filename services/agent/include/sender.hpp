#pragma once

#include <atomic>
#include <cstddef>
#include <chrono>
#include <functional>
#include <memory>
#include <string>
#include <utility>
#include <vector>

// Один и тот же запрос, который агент отправляет на каждом тике (Target из контракта)
struct HttpRequest {
    std::string url;
    std::string method = "GET";
    std::vector<std::pair<std::string, std::string>> headers;
    // Пустое тело - запрос без тела
    std::string body;
};

// Пределы совпадают с проверкой координатора (ScenarioValidator) и proto/README.md
constexpr std::size_t kMaxHeaders = 32;
constexpr std::size_t kMaxHeaderBytes = 8 * 1024;   // имена и значения вместе
constexpr std::size_t kMaxBodyBytes = 64 * 1024;

// Пустая строка - запрос корректен; иначе текст ошибки для INVALID_ARGUMENT
std::string validate_request(const HttpRequest& request);

struct SendOutcome {
    bool success = false;
    long http_code = 0;
    std::string error;
    bool timed_out = false;
};

using SendClock = std::chrono::steady_clock;

struct CompletedAttempt {
    SendClock::time_point scheduled, started, finished;
    SendOutcome outcome;
};

// One owner thread: submit, advance, wait and destruction are serialized.
// Destruction cancels every remaining transfer before releasing its resources.
class AsyncSender {
public:
    virtual ~AsyncSender() = default;
    virtual void submit(SendClock::time_point scheduled) = 0;
    virtual void advance(const std::function<void(CompletedAttempt)>& completed) = 0;
    virtual void wait(int timeout_ms) = 0;
    virtual std::size_t active() const = 0;
};

class Sender {
public:
    virtual ~Sender() = default;

    // Existing synchronous implementations (including fake senders) can use
    // the legacy scheduler. Real HTTP uses a single event loop per scenario.
    virtual std::unique_ptr<AsyncSender> make_async(const HttpRequest&, long,
                                                    int, std::atomic<bool>&) {
        return nullptr;
    }

    virtual SendOutcome send(const HttpRequest& request,
                             long timeout_ms,
                             std::atomic<bool>& stop) = 0;
};

std::shared_ptr<Sender> make_http_sender();
