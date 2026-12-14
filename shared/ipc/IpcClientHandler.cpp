#include "ipc/IpcClientHandler.h"

#include "ipc/IpcClient.h"
#include "util/Logger.h"

#include <cerrno>
#include <cstring>

#include <sys/epoll.h>
#include <sys/socket.h>

namespace pz::ipc
{

IpcClientHandler::IpcClientHandler(IpcClient* ipcClient) : m_ipcClient(ipcClient)
{
}

bool IpcClientHandler::handleConnect(int fd, pz::io::Epoll& epoll)
{
    int soError = 0;
    socklen_t len = sizeof(soError);

    if (::getsockopt(fd, SOL_SOCKET, SO_ERROR, &soError, &len) != 0)
    {
        LOG_ERROR("IPC connect check failed: getsockopt(SO_ERROR) error (fd={}, errno={}, error={})", fd, errno,
                  std::strerror(errno));
        return false;
    }

    if (soError != 0)
    {
        LOG_ERROR("IPC connect to ipcd refused (fd={}, so_error={}, error={})", fd, soError, std::strerror(soError));
        return false;
    }

    if (!epoll.mod(fd, EPOLLIN | EPOLLRDHUP))
    {
        LOG_ERROR("IPC connect aborted: epoll re-arm after connect failed (fd={}, errno={})", fd, errno);
        return false;
    }

    LOG_DEBUG("IPC socket connect completed (fd={})", fd);
    return true;
}

bool IpcClientHandler::handleRecv(int fd, IpcConnection& conn, pz::io::Epoll& epoll)
{
    if (!IpcHandler::handleRecv(fd, conn, epoll))
    {
        return false;
    }

    return true;
}

bool IpcClientHandler::handleSend(int fd, IpcConnection& conn, pz::io::Epoll& epoll)
{
    if (!IpcHandler::handleSend(fd, conn, epoll))
    {
        return false;
    }

    return true;
}

bool IpcClientHandler::ingress(int fd, pz::ipc::IpcFrameView frame)
{
    if (frame.empty())
    {
        LOG_WARN("IPC frame from ipcd dropped: empty frame (fd={})", fd);
        return false;
    }

    std::unique_ptr<IpcMessage> msg;

    const auto rc = m_codec.decode(frame, msg);
    if (rc != IpcDecodeResult::Ok)
    {
        LOG_ERROR("IPC frame from ipcd dropped: decode failed — protocol mismatch between daemons? (fd={}, rc={}, "
                  "frame_bytes={})",
                  fd, static_cast<int>(rc), frame.size);
        return false;
    }

    if (!msg)
    {
        LOG_ERROR("IPC frame from ipcd dropped: decoder returned no message (fd={}, frame_bytes={})", fd, frame.size);
        return false;
    }

    LOG_TRACE("IPC rx message:\n{}", msg->dump());

    m_rxRouter->handleIpcMessage(std::move(msg));

    return true;
}

void IpcClientHandler::egress(std::unique_ptr<IpcMessage> msg)
{
    if (!msg)
    {
        LOG_ERROR("IPC send dropped: message is null");
        return;
    }

    if (!m_ipcClient)
    {
        LOG_ERROR("IPC send dropped: IPC client is not initialized");
        return;
    }

    LOG_TRACE("IPC tx message:\n{}", msg->dump());

    std::vector<std::uint8_t> frame = m_codec.encode(msg);
    if (frame.empty())
    {
        LOG_ERROR("IPC send dropped: encode failed (dst={}, cmd={}, payload_bytes={})",
                  pz::ipc::IpcProtocol::daemonToStr(msg->getDst()), pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()),
                  msg->getPayloadLen());
        return;
    }

    const std::size_t frameSize = frame.size();

    if (!m_ipcClient->enqueueFrame(std::move(frame)))
    {
        LOG_DEBUG("IPC send dropped: enqueue rejected (frame_bytes={})", frameSize);
    }
}

void IpcClientHandler::setRxRouter(pz::router::RxRouter* rxRouter)
{
    m_rxRouter = rxRouter;
}

}
