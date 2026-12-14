#include "ipc/IpcServer.h"

#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <cerrno>

#include <sys/epoll.h>
#include <cstring>

namespace pz::ipcd
{

IpcServer::IpcServer(const pz::config::IpcConfig& cfg, pz::ipc::IpcDaemon selfId)
    : m_cfg(cfg), m_selfId(selfId), m_events(MAX_EVENTS), m_handler(std::make_unique<IpcServerHandler>(this, cfg))
{
}

IpcServer::~IpcServer()
{
    for (auto& [fd, _] : m_connections)
        m_epoll.del(fd);

    m_connections.clear();

    if (m_listener && m_listener->fd() >= 0)
        m_epoll.del(m_listener->fd());
}

bool IpcServer::init()
{
    if (m_initialized)
        return true;

    if (!initEpoll())
        return false;

    if (!initListenSocket())
        return false;

    m_initialized = true;

    LOG_INFO("IPC server listening (path={}, self={})", m_cfg.socketPath, pz::ipc::IpcProtocol::daemonToStr(m_selfId));
    return true;
}

bool IpcServer::poll(int timeoutMs)
{
    const int n = m_epoll.wait(m_events, timeoutMs);
    if (n < 0)
    {
        if (errno == EINTR)
        {
            return true;
        }

        static pz::util::LogThrottle s_waitThrottle{std::chrono::seconds(60)};
        if (s_waitThrottle.allow())
            LOG_ERROR(
                "IPC server epoll_wait failed; IPC events not processed this tick (errno={}, error={}, suppressed={})",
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

bool IpcServer::enqueueFrame(int fd, std::vector<std::uint8_t> frame)
{
    auto it = m_connections.find(fd);
    if (it == m_connections.end())
    {
        LOG_DEBUG("IPC frame dropped: destination connection is gone (fd={})", fd);
        return false;
    }

    if (frame.empty())
    {
        LOG_WARN("IPC frame dropped: encoded frame is empty (fd={})", fd);
        return false;
    }

    auto& conn = *it->second;

    if (!conn.write(frame))
    {
        static pz::util::LogThrottle s_txFullThrottle{std::chrono::seconds(60)};
        if (s_txFullThrottle.allow())
            LOG_WARN("IPC frame dropped: tx buffer full, peer is not draining (fd={}, frame_bytes={}, suppressed={})",
                     fd, frame.size(), s_txFullThrottle.suppressed());
        return false;
    }

    if (!m_epoll.mod(fd, EPOLLIN | EPOLLOUT | EPOLLRDHUP))
    {
        LOG_ERROR("IPC frame dropped: epoll EPOLLOUT arm failed (fd={}, errno={})", fd, errno);
        m_handler->closeConnection(fd, m_connections, m_epoll);
        return false;
    }

    return true;
}

bool IpcServer::initEpoll()
{
    if (!m_epoll.init())
    {
        LOG_ERROR("IPC server init failed: epoll setup error");
        return false;
    }

    return true;
}

bool IpcServer::initListenSocket()
{
    m_listener = std::make_unique<pz::socket::UnixDomainSocket>(m_cfg.socketPath);
    if (!m_listener)
    {
        LOG_ERROR("IPC server init failed: listener allocation error");
        return false;
    }

    if (!m_listener->open())
    {
        LOG_ERROR("IPC server init failed: listener socket could not be opened (path={})", m_cfg.socketPath);
        return false;
    }

    if (!m_epoll.add(m_listener->fd(), EPOLLIN | EPOLLRDHUP))
    {
        LOG_ERROR("IPC server init failed: epoll registration of listener failed (fd={}, errno={})", m_listener->fd(),
                  errno);
        return false;
    }

    LOG_DEBUG("IPC listener registered with epoll (fd={})", m_listener->fd());
    return true;
}

void IpcServer::handleEvent(int fd, std::uint32_t events)
{
    const bool isClose = (events & (EPOLLERR | EPOLLHUP | EPOLLRDHUP)) != 0;
    const bool isRecv = (events & EPOLLIN) != 0;
    const bool isSend = (events & EPOLLOUT) != 0;

    if (fd == m_epoll.getEventFd())
    {
        m_epoll.drainWakeup();
        return;
    }

    if (m_listener && fd == m_listener->fd())
    {
        if (isClose)
        {
            LOG_ERROR("IPC listener reported error/hangup; new daemon connections may fail (events=0x{:x})", events);
            return;
        }

        if (isRecv)
            m_handler->handleAccept(*m_listener, m_connections, m_epoll);

        return;
    }

    auto it = m_connections.find(fd);
    if (it == m_connections.end())
    {
        LOG_DEBUG("IPC server event for unknown fd ignored (fd={}, events=0x{:x})", fd, events);
        return;
    }

    if (isClose)
    {
        LOG_DEBUG("IPC connection hangup/error event (fd={}, events=0x{:x})", fd, events);
        m_handler->closeConnection(fd, m_connections, m_epoll);
        return;
    }

    if (isRecv)
        m_handler->handleRecv(fd, m_connections, m_epoll);

    if (isSend)
        m_handler->handleSend(fd, m_connections, m_epoll);
}

IpcServerHandler* IpcServer::handler()
{
    if (!m_handler)
    {
        LOG_ERROR("IPC server handler is not set; events cannot be dispatched");
        return nullptr;
    }
    return m_handler.get();
}

}
