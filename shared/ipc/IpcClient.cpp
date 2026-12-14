#include "ipc/IpcClient.h"

#include "config/Config.h"
#include "util/LogThrottle.h"
#include "util/Logger.h"

#include <cerrno>
#include <cstring>
#include <chrono>
#include <thread>
#include <unistd.h>

#include <sys/epoll.h>
#include <sys/socket.h>

namespace pz::ipc
{

namespace
{

int connectMaxAttempts()
{
    const auto& ipc = pz::config::Config::section(pz::config::scope::kGlobal, "ipc");
    return ipc.value("ipc_retry_attempts", 10);
}

int connectRetryDelayMs()
{
    const auto& ipc = pz::config::Config::section(pz::config::scope::kGlobal, "ipc");
    return ipc.value("ipc_retry_delay_ms", 1000);
}

}

IpcClient::IpcClient(const pz::config::IpcConfig& cfg, IpcDaemon selfId)
    : m_cfg(cfg), m_selfId(selfId), m_events(MAX_EVENTS), m_handler(std::make_unique<IpcClientHandler>(this))
{
}

IpcClient::~IpcClient()
{
    closeConnection();
}

bool IpcClient::init()
{
    if (m_initialized)
        return true;

    if (!initEpoll())
        return false;

    const int maxAttempts = connectMaxAttempts();
    const int retryDelayMs = connectRetryDelayMs();

    for (int attempt = 1; attempt <= maxAttempts; ++attempt)
    {
        if (!initSocket())
            return false;

        if (connectServer())
        {
            m_initialized = true;

            LOG_INFO("IPC link to ipcd established (self={}, path={}, attempt={})", IpcProtocol::daemonToStr(m_selfId),
                     m_cfg.socketPath, attempt);
            return true;
        }

        m_socket.reset();

        if (attempt == maxAttempts)
            break;

        LOG_WARN("IPC connect to ipcd failed; will retry in {}ms (self={}, attempt={}/{}, path={})", retryDelayMs,
                 IpcProtocol::daemonToStr(m_selfId), attempt, maxAttempts, m_cfg.socketPath);

        std::this_thread::sleep_for(std::chrono::milliseconds(retryDelayMs));
    }

    LOG_ERROR("IPC connect to ipcd gave up after {} attempts — is ipcd running? (self={}, path={})", maxAttempts,
              IpcProtocol::daemonToStr(m_selfId), m_cfg.socketPath);
    return false;
}

bool IpcClient::poll(int timeoutMs)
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
            LOG_ERROR("IPC client epoll_wait failed; IPC events not processed this tick (errno={}, error={}, "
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

bool IpcClient::enqueueFrame(std::vector<std::uint8_t> frame)
{
    static pz::util::LogThrottle s_notConnectedThrottle{std::chrono::seconds(60)};
    static pz::util::LogThrottle s_txFullThrottle{std::chrono::seconds(60)};

    if (!m_conn || !m_socket || m_state != State::Connected)
    {
        if (s_notConnectedThrottle.allow())
            LOG_WARN("IPC frame dropped: link to ipcd is down (frame_bytes={}, suppressed={})", frame.size(),
                     s_notConnectedThrottle.suppressed());
        return false;
    }

    if (frame.empty())
    {
        LOG_WARN("IPC frame dropped: encoded frame is empty");
        return false;
    }

    if (!m_conn->write(frame))
    {
        if (s_txFullThrottle.allow())
            LOG_WARN("IPC frame dropped: tx buffer full, ipcd is not draining (frame_bytes={}, suppressed={})",
                     frame.size(), s_txFullThrottle.suppressed());
        return false;
    }

    if (!m_epoll.mod(m_socket->fd(), EPOLLIN | EPOLLOUT | EPOLLRDHUP))
    {
        LOG_ERROR("IPC link to ipcd closed: epoll EPOLLOUT arm failed (fd={}, errno={})", m_socket->fd(), errno);
        closeConnection();
        return false;
    }

    return true;
}

IpcClient::State IpcClient::state() const
{
    return m_state;
}

bool IpcClient::isConnected() const
{
    return m_state == State::Connected;
}

int IpcClient::fd() const
{
    return m_socket ? m_socket->fd() : -1;
}

bool IpcClient::initEpoll()
{
    if (!m_epoll.init())
    {
        LOG_ERROR("IPC client init failed: epoll setup error");
        return false;
    }

    return true;
}

bool IpcClient::initSocket()
{
    if (m_socket)
        return true;

    m_socket = std::make_unique<pz::socket::UnixDomainSocket>(m_cfg.socketPath);
    if (!m_socket)
    {
        LOG_ERROR("IPC client init failed: socket allocation error");
        return false;
    }

    return true;
}

bool IpcClient::connectServer()
{
    const auto rc = m_socket->connect();
    if (rc == pz::socket::UnixDomainSocket::ConnectResult::Failed)
    {
        LOG_DEBUG("IPC connect to ipcd failed (path={})", m_cfg.socketPath);
        return false;
    }

    m_conn = std::make_unique<IpcConnection>(m_socket->fd(), static_cast<std::size_t>(m_cfg.rxBufferSize),
                                             static_cast<std::size_t>(m_cfg.txBufferSize));

    if (!m_conn)
    {
        LOG_ERROR("IPC connect aborted: connection allocation failed");
        closeConnection();
        return false;
    }

    if (rc == pz::socket::UnixDomainSocket::ConnectResult::Connected)
    {
        m_state = State::Connected;

        if (!m_epoll.add(m_socket->fd(), EPOLLIN | EPOLLRDHUP))
        {
            LOG_ERROR("IPC connect aborted: epoll registration of connected fd failed (fd={}, errno={})",
                      m_socket->fd(), errno);
            closeConnection();
            return false;
        }

        LOG_DEBUG("IPC socket connected synchronously (fd={})", m_socket->fd());
        return true;
    }

    m_state = State::Connecting;

    if (!m_epoll.add(m_socket->fd(), EPOLLIN | EPOLLOUT | EPOLLRDHUP))
    {
        LOG_ERROR("IPC connect aborted: epoll registration of connecting fd failed (fd={}, errno={})", m_socket->fd(),
                  errno);
        closeConnection();
        return false;
    }

    LOG_DEBUG("IPC socket connect in progress (fd={})", m_socket->fd());
    return true;
}

void IpcClient::closeConnection()
{
    if (m_socket && m_socket->fd() >= 0)
        m_epoll.del(m_socket->fd());

    m_conn.reset();

    if (m_socket)
        m_socket->close();

    m_state = State::Disconnected;
}

void IpcClient::handleEvent(int fd, std::uint32_t events)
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
        LOG_DEBUG("IPC client event for unknown fd ignored (fd={}, events=0x{:x})", fd, events);
        return;
    }

    if (m_state == State::Connecting)
    {
        if (isClose || isRecv || isSend)
        {
            if (!m_handler->handleConnect(fd, m_epoll))
            {
                closeConnection();
                return;
            }

            m_state = State::Connected;
        }

        return;
    }

    if (m_state != State::Connected || !m_conn)
    {
        LOG_DEBUG("IPC client event ignored while not connected (fd={}, state={}, events=0x{:x})", fd,
                  static_cast<int>(m_state), events);
        return;
    }

    if (isClose)
    {
        LOG_ERROR("IPC link to ipcd lost (hangup/error); this daemon no longer sends or receives IPC — restart it "
                  "(fd={}, events=0x{:x})",
                  fd, events);
        closeConnection();
        return;
    }

    if (isRecv)
    {
        if (!m_handler->handleRecv(fd, *m_conn, m_epoll))
        {
            closeConnection();
            return;
        }
    }

    if (isSend)
    {
        if (!m_handler->handleSend(fd, *m_conn, m_epoll))
        {
            closeConnection();
            return;
        }
    }
}

IpcClientHandler* IpcClient::handler()
{
    if (!m_handler)
    {
        LOG_ERROR("IPC client handler is not set; events cannot be dispatched");
        return nullptr;
    }
    return m_handler.get();
}

}
