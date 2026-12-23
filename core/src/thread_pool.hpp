#pragma once

#include <condition_variable>
#include <cstddef>
#include <deque>
#include <exception>
#include <functional>
#include <future>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <type_traits>
#include <utility>
#include <vector>

namespace gs {

// C++17 bounded worker pool. Jobs run on owned threads (never detached).
// Submit returns a future that carries the result or the job exception.
class ThreadPool {
public:
    explicit ThreadPool(std::size_t workerCount);
    ~ThreadPool();

    ThreadPool(const ThreadPool&) = delete;
    ThreadPool& operator=(const ThreadPool&) = delete;
    ThreadPool(ThreadPool&&) = delete;
    ThreadPool& operator=(ThreadPool&&) = delete;

    template <typename F>
    auto Submit(F&& fn) -> std::future<typename std::invoke_result<typename std::decay<F>::type>::type> {
        using Fn = typename std::decay<F>::type;
        using R = typename std::invoke_result<Fn>::type;
        auto task = std::make_shared<std::packaged_task<R()>>(std::forward<F>(fn));
        std::future<R> future = task->get_future();
        Enqueue([task]() { (*task)(); });
        return future;
    }

    // Stop accepting work, drain queued/running jobs, then join workers.
    // Safe to call more than once. Do not call from a pool worker.
    void Shutdown();

    bool IsShutdown() const;
    std::size_t WorkerCount() const;
    std::size_t PendingCount() const;

private:
    void Enqueue(std::function<void()> task);
    void WorkerLoop();

    mutable std::mutex mutex_;
    std::condition_variable cv_;
    std::deque<std::function<void()>> tasks_;
    std::vector<std::thread> workers_;
    bool stopping_ = false;
    bool joined_ = false;
};

// Submit every job, wait until all complete, then rethrow the first exception.
// The calling thread does not run jobs, so this is safe only when `pool` is not
// the same pool the caller is currently occupying and waiting on.
inline void ParallelInvoke(ThreadPool& pool, const std::vector<std::function<void()>>& jobs) {
    std::vector<std::future<void>> futures;
    futures.reserve(jobs.size());
    try {
        for (const auto& job : jobs) {
            futures.push_back(pool.Submit(job));
        }
    } catch (...) {
        std::exception_ptr submitError = std::current_exception();
        for (auto& future : futures) {
            try {
                future.get();
            } catch (...) {
            }
        }
        std::rethrow_exception(submitError);
    }

    std::exception_ptr firstError;
    for (auto& future : futures) {
        try {
            future.get();
        } catch (...) {
            if (!firstError) firstError = std::current_exception();
        }
    }
    if (firstError) std::rethrow_exception(firstError);
}

inline void ParallelInvoke(ThreadPool& pool, std::function<void()> job) {
    ParallelInvoke(pool, std::vector<std::function<void()>>{std::move(job)});
}

template <typename... Fns,
          typename std::enable_if<(sizeof...(Fns) > 1), int>::type = 0>
void ParallelInvoke(ThreadPool& pool, Fns&&... fns) {
    ParallelInvoke(pool, std::vector<std::function<void()>>{
                             std::function<void()>(std::forward<Fns>(fns))...});
}

}  // namespace gs
