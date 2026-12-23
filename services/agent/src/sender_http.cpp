#include "sender.hpp"

#include <curl/curl.h>
#include <algorithm>
#include <atomic>
#include <cctype>
#include <memory>
#include <unordered_map>
#include <stdexcept>
#include <string>

namespace {

size_t discard_body(char*, size_t size, size_t nmemb, void*) {
    return size * nmemb;
}

// Прерывает запрос, когда выставлен флаг остановки (Stop, отмена вызова, deadline).
int progress_cb(void* p, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
    return static_cast<std::atomic<bool>*>(p)->load() ? 1 : 0;
}

bool has_header(const HttpRequest& request, const std::string& lower_name) {
    return std::any_of(request.headers.begin(), request.headers.end(), [&](const auto& h) {
        const auto& name = h.first;
        return name.size() == lower_name.size()
            && std::equal(name.begin(), name.end(), lower_name.begin(), [](char a, char b) {
                   return std::tolower(static_cast<unsigned char>(a)) == b;
               });
    });
}

// Заголовки запроса в формате libcurl. Пустой список - nullptr
curl_slist* build_headers(const HttpRequest& request, bool sends_body) {
    curl_slist* list = nullptr;
    auto append = [&](const std::string& line) {
        curl_slist* next = curl_slist_append(list, line.c_str());
        if (!next) {
            curl_slist_free_all(list);
            throw std::runtime_error("curl_slist_append failed");
        }
        list = next;
    };

    for (const auto& [name, value] : request.headers) {
        // "Name:" libcurl понимает как «убрать заголовок», пустое значение пишется через ';'
        append(value.empty() ? name + ";" : name + ": " + value);
    }
    if (sends_body) {
        // Иначе libcurl сам добавит application/x-www-form-urlencoded и
        // Expect: 100-continue для больших тел: запрос дошёл бы не таким, как в сценарии
        if (!has_header(request, "content-type")) append("Content-Type:");
        if (!has_header(request, "expect")) append("Expect:");
    }
    return list;
}

// A multi handle owns the connection, DNS and TLS caches exclusively on one
// event-loop thread. Never share CURL_LOCK_DATA_CONNECT between threads.
using Easy = std::unique_ptr<CURL, decltype(&curl_easy_cleanup)>;
using Headers = std::unique_ptr<curl_slist, decltype(&curl_slist_free_all)>;

void configure(CURL* curl, const HttpRequest& request, curl_slist* headers,
               long timeout_ms, std::atomic<bool>& stop) {
    const bool is_get = request.method == "GET";
    const bool sends_body = !is_get && request.method != "DELETE";
    const auto set = [curl](CURLoption option, auto value) {
        auto rc = curl_easy_setopt(curl, option, value);
        if (rc != CURLE_OK) throw std::runtime_error(curl_easy_strerror(rc));
    };
    set(CURLOPT_URL, request.url.c_str());
    set(CURLOPT_WRITEFUNCTION, discard_body);
    set(CURLOPT_TIMEOUT_MS, timeout_ms);
    set(CURLOPT_CONNECTTIMEOUT_MS, timeout_ms);
    if (sends_body) {
        set(CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(request.body.size()));
        set(CURLOPT_POSTFIELDS, request.body.data());
    }
    if (!is_get && request.method != "POST") set(CURLOPT_CUSTOMREQUEST, request.method.c_str());
    if (headers) set(CURLOPT_HTTPHEADER, headers);
    set(CURLOPT_FOLLOWLOCATION, is_get ? 1L : 0L);
    set(CURLOPT_NOSIGNAL, 1L);
    set(CURLOPT_XFERINFOFUNCTION, progress_cb);
    set(CURLOPT_XFERINFODATA, &stop);
    set(CURLOPT_NOPROGRESS, 0L);
}

Headers make_headers(const HttpRequest& request) {
    return Headers(build_headers(request, request.method != "GET" && request.method != "DELETE"),
                   curl_slist_free_all);
}

SendOutcome outcome_for(CURL* curl, CURLcode rc) {
    SendOutcome out;
    out.timed_out = rc == CURLE_OPERATION_TIMEDOUT;
    if (rc == CURLE_OK) {
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &out.http_code);
        out.success = out.http_code >= 200 && out.http_code < 400;
        if (!out.success) out.error = "HTTP " + std::to_string(out.http_code);
    } else if (rc == CURLE_ABORTED_BY_CALLBACK) {
        out.error = "aborted";
    } else {
        out.error = curl_easy_strerror(rc);
    }
    return out;
}

void check_multi(CURLMcode rc) {
    if (rc != CURLM_OK) throw std::runtime_error(curl_multi_strerror(rc));
}

class HttpAsyncSender final : public AsyncSender {
public:
    HttpAsyncSender(const HttpRequest& request, long timeout_ms, int concurrency,
                    std::atomic<bool>& stop)
        : request_(request), timeout_ms_(timeout_ms), stop_(stop),
          headers_(make_headers(request_)), multi_(curl_multi_init(), curl_multi_cleanup) {
        if (!multi_) throw std::runtime_error("curl_multi_init failed");
        check_multi(curl_multi_setopt(multi_.get(), CURLMOPT_MAX_TOTAL_CONNECTIONS,
                                      static_cast<long>(concurrency)));
        check_multi(curl_multi_setopt(multi_.get(), CURLMOPT_MAXCONNECTS,
                                      static_cast<long>(concurrency)));
        transfers_.reserve(static_cast<std::size_t>(concurrency));
        idle_.reserve(static_cast<std::size_t>(concurrency));
    }

    ~HttpAsyncSender() override {
        // Easy handles must be detached before cleanup, also after cancellation.
        for (auto& entry : transfers_) curl_multi_remove_handle(multi_.get(), entry.first);
    }

    void submit(SendClock::time_point scheduled) override {
        auto started = SendClock::now();
        Easy easy(nullptr, curl_easy_cleanup);
        if (idle_.empty()) {
            easy.reset(curl_easy_init());
            if (!easy) throw std::runtime_error("curl_easy_init failed");
            // Request, headers, timeout and stop flag remain valid for the scenario.
            configure(easy.get(), request_, headers_.get(), timeout_ms_, stop_);
        } else {
            easy = std::move(idle_.back());
            idle_.pop_back();
        }
        auto* raw = easy.get();
        transfers_.emplace(raw, Transfer{std::move(easy), scheduled, started});
        auto rc = curl_multi_add_handle(multi_.get(), raw);
        if (rc != CURLM_OK) {
            transfers_.erase(raw);
            check_multi(rc);
        }
    }

    void advance(const std::function<void(CompletedAttempt)>& completed) override {
        int running = 0;
        check_multi(curl_multi_perform(multi_.get(), &running));
        int remaining = 0;
        while (auto* message = curl_multi_info_read(multi_.get(), &remaining)) {
            if (message->msg != CURLMSG_DONE) continue;
            auto finished = SendClock::now();
            auto it = transfers_.find(message->easy_handle);
            if (it == transfers_.end()) throw std::runtime_error("unknown completed transfer");
            auto result = outcome_for(message->easy_handle, message->data.result);
            auto scheduled = it->second.scheduled;
            auto started = it->second.started;
            check_multi(curl_multi_remove_handle(multi_.get(), message->easy_handle));
            idle_.push_back(std::move(it->second.easy));
            transfers_.erase(it);
            completed({scheduled, started, finished, std::move(result)});
        }
    }

    void wait(int timeout_ms) override {
        check_multi(curl_multi_poll(multi_.get(), nullptr, 0, timeout_ms, nullptr));
    }

    std::size_t active() const override { return transfers_.size(); }

private:
    struct Transfer {
        Easy easy;
        SendClock::time_point scheduled, started;
    };
    HttpRequest request_;
    long timeout_ms_;
    std::atomic<bool>& stop_;
    Headers headers_;
    std::unique_ptr<CURLM, decltype(&curl_multi_cleanup)> multi_;
    std::unordered_map<CURL*, Transfer> transfers_;
    std::vector<Easy> idle_;
};

class HttpSender final : public Sender {
public:
    std::unique_ptr<AsyncSender> make_async(const HttpRequest& request, long timeout,
                                           int concurrency, std::atomic<bool>& stop) override {
        return std::make_unique<HttpAsyncSender>(request, timeout, concurrency, stop);
    }

    SendOutcome send(const HttpRequest& request, long timeout_ms,
                     std::atomic<bool>& stop) override {
        try {
            auto headers = make_headers(request);
            auto easy = Easy(curl_easy_init(), curl_easy_cleanup);
            if (!easy) throw std::runtime_error("curl_easy_init failed");
            configure(easy.get(), request, headers.get(), timeout_ms, stop);
            return outcome_for(easy.get(), curl_easy_perform(easy.get()));
        } catch (const std::exception& e) {
            SendOutcome out;
            out.error = e.what();
            return out;
        }
    }
};

} // namespace

std::shared_ptr<Sender> make_http_sender() {
    return std::make_shared<HttpSender>();
}
