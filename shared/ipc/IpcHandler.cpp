#include "ipc/IpcHandler.h"

#include "util/Logger.h"

#include <cstring>
#include <vector>

#include <sys/epoll.h>

namespace pz::ipc
{

bool IpcHandler::handleRecv(int fd, IpcConnection& conn, pz::io::Epoll& epoll)
{
    (void)epoll;

    int ioErrno = 0;
    const IoResult rc = conn.recv(ioErrno);

    switch (rc)
    {
    case IoResult::Ok:
    case IoResult::WouldBlock:
        break;

    case IoResult::PeerClosed:
        LOG_DEBUG("IPC peer closed the connection (fd={})", fd);
        return false;

    case IoResult::BufferFull:
        LOG_ERROR("IPC connection closed: rx buffer full, peer sent more than one buffer of unframed data (fd={})", fd);
        return false;

    case IoResult::Error:
        LOG_ERROR("IPC connection closed: recv failed (fd={}, errno={}, error={})", fd, ioErrno,
                  std::strerror(ioErrno));
        return false;
    }

    return drainRxFrames(fd, conn);
}

bool IpcHandler::handleSend(int fd, IpcConnection& conn, pz::io::Epoll& epoll)
{
    int ioErrno = 0;
    const IoResult rc = conn.send(ioErrno);

    switch (rc)
    {
    case IoResult::Ok:
        if (!epoll.mod(fd, EPOLLIN | EPOLLRDHUP))
        {
            LOG_ERROR("IPC connection closed: epoll disarm EPOLLOUT failed (fd={}, errno={})", fd, errno);
            return false;
        }
        return true;

    case IoResult::WouldBlock:
        if (!epoll.mod(fd, EPOLLIN | EPOLLOUT | EPOLLRDHUP))
        {
            LOG_ERROR("IPC connection closed: epoll re-arm EPOLLOUT failed (fd={}, errno={})", fd, errno);
            return false;
        }
        return true;

    case IoResult::PeerClosed:
        LOG_DEBUG("IPC peer closed the connection during tx flush (fd={})", fd);
        return false;

    case IoResult::BufferFull:
        LOG_ERROR("IPC connection closed: unexpected BufferFull during tx flush (fd={})", fd);
        return false;

    case IoResult::Error:
        LOG_ERROR("IPC connection closed: send failed (fd={}, errno={}, error={})", fd, ioErrno,
                  std::strerror(ioErrno));
        return false;
    }

    return false;
}

bool IpcHandler::drainRxFrames(int fd, IpcConnection& conn)
{
    auto& rx = conn.rx();

    LOG_TRACE("IPC rx buffer (fd={}, used={}/{}, used_pct={:.2f}, free={})", fd, rx.readable(), rx.capacity(),
              rx.capacity() > 0 ? (static_cast<double>(rx.readable()) * 100.0 / static_cast<double>(rx.capacity()))
                                : 0.0,
              rx.writable());

    while (true)
    {
        if (rx.readable() < sizeof(IpcWireHeader))
            return true;

        std::uint8_t headerBuf[sizeof(IpcWireHeader)]{};
        if (rx.peek(headerBuf, sizeof(headerBuf)) < sizeof(headerBuf))
        {
            LOG_TRACE("IPC rx waiting for header (fd={}, readable={}, header_len={})", fd, rx.readable(),
                      sizeof(IpcWireHeader));
            return true;
        }

        std::size_t frameSize = 0;
        const IpcPeekResult peekRc = m_codec.peekFrameSize(headerBuf, sizeof(headerBuf), frameSize);

        if (peekRc == IpcPeekResult::NeedMoreData)
            return true;

        if (peekRc == IpcPeekResult::InvalidFrame)
        {
            LOG_ERROR("IPC connection closed: invalid frame header, stream is out of sync (fd={}, readable={})", fd,
                      rx.readable());
            return false;
        }

        if (frameSize == 0 || frameSize > IPC_MAX_FRAME_SIZE)
        {
            LOG_ERROR("IPC connection closed: frame size out of range (fd={}, frame_size={}, max_frame_size={})", fd,
                      frameSize, IPC_MAX_FRAME_SIZE);
            return false;
        }

        if (rx.readable() < frameSize)
        {
            LOG_TRACE("IPC rx waiting for frame body (fd={}, readable={}, frame_size={})", fd, rx.readable(),
                      frameSize);
            return true;
        }

        if (rx.readLen() >= frameSize)
        {
            IpcFrameView frame{rx.readPtr(), frameSize};

            LOG_TRACE("IPC rx frame ready (fd={}, frame_size={}, contiguous=true)", fd, frameSize);

            if (!ingress(fd, frame))
            {
                LOG_ERROR("IPC connection closed: frame handling failed (fd={}, frame_size={})", fd, frameSize);
                return false;
            }
        }
        else
        {
            std::vector<std::uint8_t> frameBuf(frameSize);

            if (rx.peek(frameBuf.data(), frameSize) < frameSize)
            {
                LOG_ERROR(
                    "IPC connection closed: wrapped frame could not be reassembled (fd={}, readable={}, frame_size={})",
                    fd, rx.readable(), frameSize);
                return false;
            }

            IpcFrameView frame{frameBuf.data(), frameBuf.size()};

            LOG_TRACE("IPC rx frame ready (fd={}, frame_size={}, contiguous=false, first_chunk={})", fd, frameSize,
                      rx.readLen());

            if (!ingress(fd, frame))
            {
                LOG_ERROR("IPC connection closed: frame handling failed (fd={}, frame_size={})", fd, frameSize);
                return false;
            }
        }

        rx.consume(frameSize);
    }
}

}
