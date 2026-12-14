#include "icmp/IcmpEngine.h"

#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <cerrno>

#include <sys/epoll.h>
#include <cstring>

namespace pz::probed
{

IcmpEngine::IcmpEngine() : m_events(MAX_EVENTS), m_handler(std::make_unique<IcmpEngineHandler>(this))
{
}

IcmpEngine::~IcmpEngine()
{
    closeConnection();
}

bool IcmpEngine::init()
{
    if (m_initialized)
        return true;

    if (!initEpoll())
        return false;

    if (!initSocket())
        return false;

    if (!initConnection())
        return false;

    if (!m_epoll.add(m_socket->fd(), EPOLLIN | EPOLLRDHUP))
    {
        LOG_ERROR("ICMP engine init failed: epoll registration of socket failed (fd={}, errno={})", m_socket->fd(),
                  errno);
        closeConnection();
        return false;
    }

    m_initialized = true;

    LOG_INFO("ICMP engine ready: raw socket open (fd={})", m_socket->fd());
    return true;
}

bool IcmpEngine::poll(int timeoutMs)
{
    if (!isOpened())
    {
        const auto now = std::chrono::steady_clock::now();
        if (now < m_nextReopenAt)
            return true;
        m_nextReopenAt = now + REOPEN_BACKOFF;

        if (!reopen())
        {
            if (m_reopenLatch.fail())
                LOG_ERROR("ICMP socket reopen failed; probing suspended, retrying every {}s (last_error={})",
                          REOPEN_BACKOFF.count(), std::strerror(errno));
            return true;
        }
        m_reopenLatch.ok();
        m_reopenLatch.reset();
    }

    const int n = m_epoll.wait(m_events, timeoutMs);
    if (n < 0)
    {
        if (errno == EINTR)
            return true;

        static pz::util::LogThrottle s_waitThrottle{std::chrono::seconds(60)};
        if (s_waitThrottle.allow())
            LOG_ERROR("ICMP engine epoll_wait failed; ICMP events not processed this tick (errno={}, error={}, "
                      "suppressed={})",
                      errno, std::strerror(errno), s_waitThrottle.suppressed());
        return false;
    }

    for (int i = 0; i < n; ++i)
    {
        const int fd = m_events[i].data.fd;
        const std::uint32_t events = m_events[i].events;

        handleEvent(fd, events);
    }

    return true;
}

bool IcmpEngine::sendPacket(std::unique_ptr<IcmpPacket> packet, std::string dstIp)
{
    if (!m_handler)
    {
        LOG_ERROR("ICMP send dropped: engine handler is not wired");
        return false;
    }

    m_handler->egress(std::move(packet), std::move(dstIp));
    return true;
}

bool IcmpEngine::enqueueFrame(std::vector<std::uint8_t> frame, std::string dstIp)
{
    if (frame.empty())
    {
        LOG_DEBUG("ICMP send dropped: encoded frame is empty (dst={})", dstIp);
        return false;
    }

    if (!m_socket || !m_conn || m_socket->fd() < 0)
    {
        LOG_DEBUG("ICMP send dropped: socket is closed, awaiting reopen (dst={})", dstIp);
        return false;
    }

    if (!m_conn->write(std::move(frame), std::move(dstIp)))
    {
        static pz::util::LogThrottle s_txFullThrottle{std::chrono::seconds(60)};
        if (s_txFullThrottle.allow())
            LOG_WARN("ICMP send dropped: tx queue full; targets in this sweep may be reported unreachable (dst={}, "
                     "suppressed={})",
                     dstIp, s_txFullThrottle.suppressed());
        return false;
    }

    if (!m_epoll.mod(m_socket->fd(), EPOLLIN | EPOLLOUT | EPOLLRDHUP))
    {
        LOG_ERROR("ICMP send stalled: epoll EPOLLOUT arm failed (fd={}, errno={})", m_socket->fd(), errno);
        closeConnection();
        return false;
    }

    return true;
}

bool IcmpEngine::isOpened() const
{
    return m_socket && m_socket->fd() >= 0 && m_conn != nullptr;
}

int IcmpEngine::fd() const
{
    return m_socket ? m_socket->fd() : -1;
}

IcmpEngineHandler* IcmpEngine::handler()
{
    if (!m_handler)
    {
        LOG_ERROR("ICMP engine handler is not wired; events cannot be dispatched");
        return nullptr;
    }

    return m_handler.get();
}

bool IcmpEngine::initEpoll()
{
    if (!m_epoll.init())
    {
        LOG_ERROR("ICMP engine init failed: epoll setup error");
        return false;
    }

    return true;
}

bool IcmpEngine::initSocket()
{
    if (m_socket)
        return true;

    m_socket = std::make_unique<pz::socket::IcmpSocket>();
    if (!m_socket)
    {
        LOG_ERROR("ICMP engine init failed: socket allocation error");
        return false;
    }

    if (!m_socket->open())
    {
        LOG_DEBUG("ICMP raw socket open failed (errno={}, error={})", errno, std::strerror(errno));
        m_socket.reset();
        return false;
    }

    return true;
}

bool IcmpEngine::initConnection()
{
    if (m_conn)
        return true;

    if (!m_socket || m_socket->fd() < 0)
    {
        LOG_ERROR("ICMP engine init failed: socket is not open");
        return false;
    }

    m_conn = std::make_unique<IcmpConnection>(m_socket->fd());
    if (!m_conn)
    {
        LOG_ERROR("ICMP engine init failed: connection allocation error");
        return false;
    }

    return true;
}

bool IcmpEngine::reopen()
{
    closeConnection();

    if (!initSocket())
        return false;

    if (!initConnection())
        return false;

    if (!m_epoll.add(m_socket->fd(), EPOLLIN | EPOLLRDHUP))
    {
        LOG_DEBUG("ICMP socket reopen: epoll registration failed (fd={}, errno={})", m_socket->fd(), errno);
        closeConnection();
        return false;
    }

    m_initialized = true;
    LOG_INFO("ICMP socket reopened; probing resumed (fd={})", m_socket->fd());
    return true;
}

void IcmpEngine::closeConnection()
{
    if (m_socket && m_socket->fd() >= 0)
        m_epoll.del(m_socket->fd());

    m_conn.reset();

    if (m_socket)
        m_socket->close();

    m_socket.reset();

    m_initialized = false;
}

void IcmpEngine::handleEvent(int fd, std::uint32_t events)
{
    const bool isClose = (events & (EPOLLERR | EPOLLHUP | EPOLLRDHUP)) != 0;
    const bool isRecv = (events & EPOLLIN) != 0;
    const bool isSend = (events & EPOLLOUT) != 0;

    if (fd == m_epoll.getEventFd())
    {
        m_epoll.drainWakeup();
        return;
    }

    if (!m_socket || fd != m_socket->fd())
    {
        LOG_DEBUG("ICMP engine event for unknown fd ignored (fd={}, events=0x{:x})", fd, events);
        return;
    }

    if (!m_conn)
    {
        LOG_DEBUG("ICMP engine event ignored: no connection (fd={}, events=0x{:x})", fd, events);
        return;
    }

    if (isClose)
    {
        LOG_WARN("ICMP socket closed on error/hangup; probing suspended, reopening in {}s (fd={}, events=0x{:x})",
                 REOPEN_BACKOFF.count(), fd, events);
        closeConnection();
        return;
    }

    if (isRecv)
    {
        if (!m_handler->handleRecv(fd, *m_conn, m_epoll))
        {
            LOG_DEBUG("ICMP socket closed after recv failure; reopening (fd={})", fd);
            closeConnection();
            return;
        }
    }

    if (isSend)
    {
        if (!m_handler->handleSend(fd, *m_conn, m_epoll))
        {
            LOG_DEBUG("ICMP socket closed after send failure; reopening (fd={})", fd);
            closeConnection();
            return;
        }
    }
}

}
