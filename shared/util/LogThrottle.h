#pragma once

#include <chrono>
#include <cstdint>

namespace pz::util
{
class LogThrottle
{
public:
    explicit LogThrottle(std::chrono::steady_clock::duration interval) : m_interval(interval)
    {
    }

    bool allow()
    {
        const auto now = std::chrono::steady_clock::now();
        if (m_armed && now - m_last < m_interval)
        {
            ++m_pending;
            return false;
        }
        m_armed = true;
        m_last = now;
        m_suppressed = m_pending;
        m_pending = 0;
        return true;
    }

    std::uint64_t suppressed() const
    {
        return m_suppressed;
    }

private:
    std::chrono::steady_clock::duration m_interval;
    std::chrono::steady_clock::time_point m_last{};
    bool m_armed = false;
    std::uint64_t m_pending = 0;
    std::uint64_t m_suppressed = 0;
};

class FailureLatch
{
public:
    bool fail()
    {
        ++m_streak;
        if (m_failing)
            return false;
        m_failing = true;
        return true;
    }

    bool ok()
    {
        if (!m_failing)
        {
            m_streak = 0;
            return false;
        }
        m_failing = false;
        return true;
    }

    void reset()
    {
        m_streak = 0;
    }

    bool failing() const
    {
        return m_failing;
    }

    std::uint64_t failures() const
    {
        return m_streak;
    }

private:
    bool m_failing = false;
    std::uint64_t m_streak = 0;
};

}
