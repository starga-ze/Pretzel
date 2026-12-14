#pragma once

#include <chrono>
#include <cstdint>
#include <string>
#include <vector>

namespace pz::engined
{
class LogTailService
{
public:
    void start();

    void poll(std::chrono::steady_clock::time_point now);

private:
    struct Entry
    {
        std::string ts;
        std::string loc;
        std::string message;
        int level{2};
    };

    void tailDaemon(const std::string& daemon);
    bool flushBatch(const std::string& daemon, const std::vector<Entry>& entries, std::uint64_t inode,
                    std::uint64_t newOffset);
    void prune();

    std::chrono::steady_clock::time_point m_lastPollAt{};
    std::chrono::steady_clock::time_point m_lastPruneAt{};
    bool m_started{false};
};

}
