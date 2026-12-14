#pragma once

#include <cstddef>
#include <cstdint>
#include <optional>
#include <unordered_map>
#include <utility>

namespace pz::algorithm
{
template <typename T>
class TicketMap
{
public:
    static constexpr std::size_t kDefaultBound = 256;

    explicit TicketMap(std::size_t bound = kDefaultBound) : m_bound(bound == 0 ? kDefaultBound : bound)
    {
    }

    std::uint32_t next()
    {
        return m_next++;
    }

    void put(std::uint32_t ticket, T value)
    {
        if (m_entries.size() > m_bound)
            m_entries.clear();

        m_entries[ticket] = std::move(value);
    }

    std::optional<T> take(std::uint32_t ticket)
    {
        const auto it = m_entries.find(ticket);
        if (it == m_entries.end())
            return std::nullopt;

        T out = std::move(it->second);
        m_entries.erase(it);
        return out;
    }

    void discard(std::uint32_t ticket)
    {
        m_entries.erase(ticket);
    }

    bool contains(std::uint32_t ticket) const
    {
        return m_entries.find(ticket) != m_entries.end();
    }

    const T* peek(std::uint32_t ticket) const
    {
        const auto it = m_entries.find(ticket);
        return it == m_entries.end() ? nullptr : &it->second;
    }

    T& operator[](std::uint32_t ticket)
    {
        if (m_entries.size() > m_bound)
            m_entries.clear();

        return m_entries[ticket];
    }

    std::size_t size() const
    {
        return m_entries.size();
    }

    std::size_t bound() const
    {
        return m_bound;
    }

private:
    std::unordered_map<std::uint32_t, T> m_entries;
    std::uint32_t m_next{1};
    std::size_t m_bound;
};

}
