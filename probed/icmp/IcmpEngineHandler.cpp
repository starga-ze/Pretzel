#include "icmp/IcmpEngineHandler.h"

#include "icmp/IcmpEngine.h"
#include "router/ProbedRxRouter.h"
#include "util/Logger.h"
#include "util/LogThrottle.h"

#include <sys/epoll.h>
#include <cstring>

namespace pz::probed
{

IcmpEngineHandler::IcmpEngineHandler(IcmpEngine* icmpEngine) : m_icmpEngine(icmpEngine)
{
}

bool IcmpEngineHandler::handleRecv(int fd, IcmpConnection& conn, pz::io::Epoll& epoll)
{
    (void)epoll;

    int outErrno = 0;
    const auto rc = conn.recv(outErrno);

    switch (rc)
    {
    case IcmpIoResult::Ok:
    case IcmpIoResult::WouldBlock:
        break;

    case IcmpIoResult::BufferFull:
        static pz::util::LogThrottle s_rxFullThrottle{std::chrono::seconds(60)};
        if (s_rxFullThrottle.allow())
            LOG_WARN("ICMP rx queue full; replies dropped and targets may be reported unreachable (fd={}, queued={}, "
                     "suppressed={})",
                     fd, conn.rxQueueSize(), s_rxFullThrottle.suppressed());
        break;

    case IcmpIoResult::PeerClosed:
        LOG_WARN("ICMP socket recv reported peer closed; socket will be reopened (fd={})", fd);
        return false;

    case IcmpIoResult::Error:
        LOG_WARN("ICMP socket recv failed; socket will be reopened (fd={}, errno={}, error={})", fd, outErrno,
                 std::strerror(outErrno));
        return false;
    }

    IcmpConnection::RxFrame rxFrame;
    while (conn.read(rxFrame))
    {
        IcmpFrameView frame{
            rxFrame.bytes.data(),
            rxFrame.bytes.size(),
        };

        if (!ingress(fd, rxFrame.srcIp, frame))
            return false;
    }

    return true;
}

bool IcmpEngineHandler::handleSend(int fd, IcmpConnection& conn, pz::io::Epoll& epoll)
{
    int outErrno = 0;
    const auto rc = conn.send(outErrno);

    switch (rc)
    {
    case IcmpIoResult::Ok:
        break;

    case IcmpIoResult::WouldBlock:
        return true;

    case IcmpIoResult::BufferFull:
        LOG_WARN("ICMP socket tx flush hit unexpected BufferFull; socket will be reopened (fd={})", fd);
        return true;

    case IcmpIoResult::PeerClosed:
        LOG_WARN("ICMP socket send reported peer closed; socket will be reopened (fd={})", fd);
        return false;

    case IcmpIoResult::Error:
        LOG_WARN("ICMP socket send failed; socket will be reopened (fd={}, errno={}, error={})", fd, outErrno,
                 std::strerror(outErrno));
        return false;
    }

    if (!conn.hasPendingTx())
    {
        if (!epoll.mod(fd, EPOLLIN | EPOLLRDHUP))
        {
            LOG_ERROR("ICMP socket stalled: epoll disarm EPOLLOUT failed (fd={}, errno={})", fd, errno);
            return false;
        }
    }

    return true;
}

bool IcmpEngineHandler::ingress(int fd, const std::string& srcIp, IcmpFrameView frame)
{
    if (frame.empty())
    {
        LOG_TRACE("ICMP packet ignored: empty (fd={}, src={})", fd, srcIp);
        return false;
    }

    std::unique_ptr<IcmpPacket> packet;
    const auto rc = m_codec.decode(frame, packet);
    if (rc != IcmpDecodeResult::Ok)
    {
        LOG_TRACE("ICMP packet ignored: decode failed (src={}, rc={}, bytes={})", srcIp, static_cast<int>(rc),
                  frame.size);
        return true;
    }

    if (!packet)
    {
        LOG_TRACE("ICMP packet ignored: decoder returned no packet (src={})", srcIp);
        return true;
    }

    LOG_TRACE("ICMP rx packet (src={}):\n{}", srcIp, packet->dump());

    if (!m_rxRouter)
    {
        LOG_ERROR("ICMP packet dropped: rx router is not wired (src={})", srcIp);
        return true;
    }

    m_rxRouter->handleIcmpPacket(srcIp, std::move(packet));
    return true;
}

void IcmpEngineHandler::egress(std::unique_ptr<IcmpPacket> packet, std::string dstIp)
{
    if (!packet)
    {
        LOG_WARN("ICMP send dropped: packet is null (dst={})", dstIp);
        return;
    }

    if (dstIp.empty())
    {
        LOG_WARN("ICMP send dropped: destination is empty");
        return;
    }

    if (!m_icmpEngine)
    {
        LOG_ERROR("ICMP send dropped: ICMP engine is not wired");
        return;
    }

    LOG_TRACE("ICMP tx packet (dst={}):\n{}", dstIp, packet->dump());

    std::vector<std::uint8_t> frame = m_codec.encode(packet);
    if (frame.empty())
    {
        LOG_ERROR("ICMP send dropped: encode failed (dst={})", dstIp);
        return;
    }

    if (!m_icmpEngine->enqueueFrame(std::move(frame), std::move(dstIp)))
        LOG_DEBUG("ICMP send dropped: enqueue rejected");
}

void IcmpEngineHandler::setRxRouter(ProbedRxRouter* rxRouter)
{
    m_rxRouter = rxRouter;
}

}
