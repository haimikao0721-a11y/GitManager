#include "thread_pool.hpp"

#include <algorithm>

namespace gs {

ThreadPool::ThreadPool(std::size_t workerCount) {
    if (workerCount == 0) workerCount = 1;
    workers_.reserve(workerCount);
    try {
        for (std::size_t i = 0; i < workerCount; ++i) {
            workers_.emplace_back([this]() { WorkerLoop(); });
        }
    } catch (...) {
        {
            std::lock_guard<std::mutex> lock(mutex_);
            stopping_ = true;
        }
        cv_.notify_all();
        for (auto& worker : workers_) {
            if (worker.joinable()) worker.join();
        }
        throw;
    }
}

ThreadPool::~ThreadPool() {
    try {
        Shutdown();
    } catch (...) {
    }
}

void ThreadPool::Enqueue(std::function<void()> task) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (stopping_) {
            throw std::runtime_error("ThreadPool is shut down");
        }
        tasks_.push_back(std::move(task));
    }
    cv_.notify_one();
}

void ThreadPool::WorkerLoop() {
    for (;;) {
        std::function<void()> task;
        {
            std::unique_lock<std::mutex> lock(mutex_);
            cv_.wait(lock, [this]() { return stopping_ || !tasks_.empty(); });
            if (tasks_.empty()) {
                if (stopping_) return;
                continue;
            }
            task = std::move(tasks_.front());
            tasks_.pop_front();
        }
        task();
    }
}

void ThreadPool::Shutdown() {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (joined_) return;
        stopping_ = true;
    }
    cv_.notify_all();
    const std::thread::id self = std::this_thread::get_id();
    for (auto& worker : workers_) {
        if (!worker.joinable()) continue;
        if (worker.get_id() == self) {
            throw std::runtime_error("ThreadPool::Shutdown cannot join the calling worker");
        }
        worker.join();
    }
    std::lock_guard<std::mutex> lock(mutex_);
    joined_ = true;
}

bool ThreadPool::IsShutdown() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return stopping_;
}

std::size_t ThreadPool::WorkerCount() const {
    return workers_.size();
}

std::size_t ThreadPool::PendingCount() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return tasks_.size();
}

}  // namespace gs
