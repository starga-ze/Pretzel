#include "ipc/IpcServerHandler.h"

#include "ipc/IpcProtocol.h"
#include "ipc/IpcServer.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <cerrno>
#include <unistd.h>
#include <unordered_map>
#include <vector>
#include <cstring>

using namespace pz::ipc;

namespace pz::ipcd
{

IpcServerHandler::IpcServerHandler(IpcServer* ipcServer, const pz::config::IpcConfig& cfg)
    : m_ipcServer(ipcServer), m_cfg(cfg)
{
}

void IpcServerHandler::handleAccept(pz::socket::UnixDomainSocket& listener,
                                    std::unordered_map<int, std::unique_ptr<pz::ipc::IpcConnection>>& connections,
                                    pz::io::Epoll& epoll)
{
    while (true)
    {
        const int fd = listener.accept();
        if (fd < 0)
        {
            if (errno == EINTR)
            {
                continue;
            }

            if (errno == EAGAIN || errno == EWOULDBLOCK)
            {
                break;
            }

            LOG_ERROR("IPC accept failed; pending daemon connections deferred to next event (errno={}, error={})",
                      errno, std::strerror(errno));
            break;
        }

        if (connections.size() >= static_cast<std::size_t>(m_cfg.maxConnections))
        {
            LOG_WARN("IPC connection refused: connection limit reached (max={}, fd={})", m_cfg.maxConnections, fd);
            ::close(fd);
            continue;
        }

        auto conn = std::make_unique<IpcConnection>(fd, static_cast<std::size_t>(m_cfg.rxBufferSize),
                                                    static_cast<std::size_t>(m_cfg.txBufferSize));

        if (!conn)
        {
            LOG_ERROR("IPC connection refused: allocation failed (fd={})", fd);
            ::close(fd);
            continue;
        }

        if (!epoll.add(fd, EPOLLIN | EPOLLRDHUP))
        {
            LOG_ERROR("IPC connection refused: epoll registration failed (fd={}, errno={})", fd, errno);
            ::close(fd);
            continue;
        }

        connections.emplace(fd, std::move(conn));

        LOG_DEBUG("IPC connection accepted (fd={}, connections={})", fd, connections.size());
    }
}

bool IpcServerHandler::handleRecv(int fd, std::unordered_map<int, std::unique_ptr<IpcConnection>>& connections,
                                  pz::io::Epoll& epoll)
{
    auto it = connections.find(fd);
    if (it == connections.end())
    {
        return false;
    }

    if (!IpcHandler::handleRecv(fd, *it->second, epoll))
    {
        closeConnection(fd, connections, epoll);
        return false;
    }

    return true;
}

bool IpcServerHandler::handleSend(int fd, std::unordered_map<int, std::unique_ptr<pz::ipc::IpcConnection>>& connections,
                                  pz::io::Epoll& epoll)
{
    auto it = connections.find(fd);
    if (it == connections.end())
    {
        return false;
    }

    if (!pz::ipc::IpcHandler::handleSend(fd, *it->second, epoll))
    {
        closeConnection(fd, connections, epoll);
        return false;
    }

    return true;
}

void IpcServerHandler::closeConnection(int fd,
                                       std::unordered_map<int, std::unique_ptr<pz::ipc::IpcConnection>>& connections,
                                       pz::io::Epoll& epoll)
{
    removeRoute(fd);

    auto it = connections.find(fd);
    if (it == connections.end())
    {
        return;
    }

    epoll.del(fd);
    connections.erase(it);

    LOG_DEBUG("IPC connection closed (fd={}, connections={})", fd, connections.size());
}

bool IpcServerHandler::ingress(int fd, pz::ipc::IpcFrameView frame)
{
    if (frame.empty())
    {
        LOG_WARN("IPC frame dropped: empty frame (fd={})", fd);
        return false;
    }

    if (!m_rxRouter)
    {
        LOG_ERROR("IPC frame dropped: rx router is not wired (fd={})", fd);
        return false;
    }

    std::unique_ptr<pz::ipc::IpcMessage> msg;

    const auto rc = m_codec.decode(frame, msg);
    if (rc != pz::ipc::IpcDecodeResult::Ok)
    {
        LOG_ERROR(
            "IPC frame dropped: decode failed — protocol mismatch between daemons? (fd={}, rc={}, frame_bytes={})", fd,
            static_cast<int>(rc), frame.size);
        return false;
    }

    if (!msg)
    {
        LOG_ERROR("IPC frame dropped: decoder returned no message (fd={}, frame_bytes={})", fd, frame.size);
        return false;
    }

    if (!bindRoute(msg->getSrc(), fd))
    {
        LOG_ERROR("IPC message rejected: sender's route is bound to another connection (src={}, fd={})",
                  pz::ipc::IpcProtocol::daemonToStr(msg->getSrc()), fd);
        return false;
    }

    LOG_TRACE("IPC rx message:\n{}", msg->dump());

    m_rxRouter->handleIpcMessage(std::move(msg));

    return true;
}

void IpcServerHandler::egress(std::unique_ptr<pz::ipc::IpcMessage> msg)
{
    if (!msg)
    {
        LOG_WARN("IPC send dropped: message is null");
        return;
    }

    if (!m_ipcServer)
    {
        LOG_ERROR("IPC send dropped: IPC server is not wired");
        return;
    }

    if (msg->getDst() == pz::ipc::IpcDaemon::Broadcast ||
        pz::ipc::IpcProtocol::hasFlag(msg->getFlags(), pz::ipc::IpcFlag::Broadcast))
    {
        broadcast(std::move(msg));
        return;
    }

    unicast(std::move(msg));
}

void IpcServerHandler::unicast(std::unique_ptr<pz::ipc::IpcMessage> msg)
{
    if (!msg)
    {
        return;
    }

    const int fd = findRoute(msg->getDst());
    if (fd < 0)
    {
        static std::unordered_map<int, pz::util::LogThrottle> s_noRouteThrottle;
        auto& throttle = s_noRouteThrottle.try_emplace(static_cast<int>(msg->getDst()), std::chrono::seconds(60)).first->second;
        if (throttle.allow())
            LOG_WARN("IPC message dropped: destination daemon is not connected (dst={}, src={}, cmd={}, suppressed={})",
                     pz::ipc::IpcProtocol::daemonToStr(msg->getDst()), pz::ipc::IpcProtocol::daemonToStr(msg->getSrc()),
                     pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()), throttle.suppressed());
        return;
    }

    sendFrame(fd, msg);
}

void IpcServerHandler::broadcast(std::unique_ptr<pz::ipc::IpcMessage> msg)
{
    if (!msg)
    {
        return;
    }

    LOG_TRACE("IPC broadcast message:\n{}", msg->dump());

    std::vector<std::uint8_t> frame = m_codec.encode(msg);
    if (frame.empty())
    {
        LOG_ERROR("IPC broadcast dropped: encode failed (cmd={}, payload_bytes={})",
                  pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()), msg->getPayloadLen());
        return;
    }

    for (const auto& [daemon, state] : m_runtimeTable)
    {
        if (state.fd < 0)
        {
            continue;
        }

        if (daemon == msg->getSrc() || daemon == pz::ipc::IpcDaemon::Ipcd || daemon == pz::ipc::IpcDaemon::Broadcast)
        {
            continue;
        }

        std::vector<std::uint8_t> copiedFrame = frame;

        if (!m_ipcServer->enqueueFrame(state.fd, std::move(copiedFrame)))
        {
            LOG_WARN("IPC broadcast not delivered to one daemon: enqueue failed (daemon={}, cmd={}, frame_bytes={})",
                     pz::ipc::IpcProtocol::daemonToStr(daemon), pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()),
                     frame.size());
        }
    }
}

bool IpcServerHandler::sendFrame(int fd, const std::unique_ptr<pz::ipc::IpcMessage>& msg)
{
    if (!msg)
    {
        LOG_WARN("IPC send dropped: message is null (fd={})", fd);
        return false;
    }

    LOG_TRACE("IPC tx message:\n{}", msg->dump());

    std::vector<std::uint8_t> frame = m_codec.encode(msg);
    if (frame.empty())
    {
        LOG_ERROR("IPC send dropped: encode failed (dst={}, cmd={}, payload_bytes={})",
                  pz::ipc::IpcProtocol::daemonToStr(msg->getDst()), pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()),
                  msg->getPayloadLen());
        return false;
    }

    const std::size_t frameSize = frame.size();

    if (!m_ipcServer->enqueueFrame(fd, std::move(frame)))
    {
        LOG_DEBUG("IPC send dropped: enqueue rejected (fd={}, dst={}, frame_bytes={})", fd,
                  pz::ipc::IpcProtocol::daemonToStr(msg->getDst()), frameSize);
        return false;
    }

    return true;
}

bool IpcServerHandler::bindRoute(pz::ipc::IpcDaemon daemon, int fd)
{
    auto it = m_runtimeTable.find(daemon);
    if (it == m_runtimeTable.end())
    {
        RuntimeState state;
        state.fd = fd;
        state.ready = false;
        state.generation = 1;

        m_runtimeTable.emplace(daemon, state);

        LOG_INFO("IPC peer registered (daemon={}, fd={}, peers={})", pz::ipc::IpcProtocol::daemonToStr(daemon), fd,
                 m_runtimeTable.size());
        return true;
    }

    RuntimeState& state = it->second;

    if (state.fd == fd)
    {
        LOG_TRACE("IPC route unchanged (daemon={}, fd={}, ready={}, gen={})", pz::ipc::IpcProtocol::daemonToStr(daemon),
                  fd, state.ready, state.generation);
        return true;
    }

    if (state.fd >= 0 && state.fd != fd)
    {
        LOG_ERROR("IPC route takeover refused: daemon is already bound to a live connection — duplicate daemon "
                  "instance? (daemon={}, bound_fd={}, new_fd={})",
                  pz::ipc::IpcProtocol::daemonToStr(daemon), state.fd, fd);
        return false;
    }

    state.fd = fd;
    state.ready = false;
    state.appliedVersion = 0;
    state.generation++;

    LOG_INFO("IPC peer reconnected (daemon={}, fd={}, gen={})", pz::ipc::IpcProtocol::daemonToStr(daemon), fd,
             state.generation);

    return true;
}

int IpcServerHandler::findRoute(pz::ipc::IpcDaemon daemon) const
{
    auto it = m_runtimeTable.find(daemon);
    if (it == m_runtimeTable.end())
    {
        return -1;
    }

    const RuntimeState& state = it->second;

    if (state.fd < 0)
    {
        return -1;
    }

    return state.fd;
}

void IpcServerHandler::removeRoute(int fd)
{
    for (auto& [daemon, state] : m_runtimeTable)
    {
        if (state.fd != fd)
        {
            continue;
        }

        state.fd = -1;
        state.ready = false;
        state.appliedVersion = 0;

        LOG_INFO("IPC peer disconnected; messages to it are dropped until it reconnects (daemon={}, fd={})",
                 pz::ipc::IpcProtocol::daemonToStr(daemon), fd);
    }
}

void IpcServerHandler::markRuntimeReady(pz::ipc::IpcDaemon daemon, bool ready, uint64_t appliedVersion)
{
    auto it = m_runtimeTable.find(daemon);
    if (it == m_runtimeTable.end())
    {
        LOG_WARN("RuntimeReady ignored: daemon never sent ClientHello (daemon={})",
                 pz::ipc::IpcProtocol::daemonToStr(daemon));
        return;
    }

    const bool prevReady = it->second.ready;
    const uint64_t prevVersion = it->second.appliedVersion;

    it->second.ready = ready;

    if (appliedVersion > 0)
    {
        it->second.appliedVersion = appliedVersion;
    }

    if (it->second.ready != prevReady || it->second.appliedVersion != prevVersion)
    {
        LOG_INFO("Daemon runtime state changed (daemon={}, ready={}, applied_version={})",
                 pz::ipc::IpcProtocol::daemonToStr(daemon), it->second.ready, it->second.appliedVersion);
    }
}

const std::unordered_map<pz::ipc::IpcDaemon, RuntimeState>& IpcServerHandler::getRuntimeTable() const
{
    return m_runtimeTable;
}

void IpcServerHandler::setRxRouter(pz::router::RxRouter* rxRouter)
{
    m_rxRouter = rxRouter;
}

}
