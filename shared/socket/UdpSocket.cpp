#include "socket/UdpSocket.h"

#include "util/Logger.h"

#include <cerrno>
#include <cstring>
#include <fcntl.h>
#include <sys/socket.h>
#include <unistd.h>

namespace pz::socket
{

UdpSocket::~UdpSocket()
{
    close();
}

bool UdpSocket::open()
{
    if (m_fd >= 0)
    {
        LOG_DEBUG("UDP socket open skipped: already open (fd={})", m_fd);
        return true;
    }

    m_fd = ::socket(AF_INET, SOCK_DGRAM, 0);
    if (m_fd < 0)
    {
        LOG_ERROR("UDP socket creation failed (errno={}, error={})", errno, std::strerror(errno));
        return false;
    }

    if (!setNonBlocking(m_fd))
    {
        LOG_ERROR("UDP socket setNonBlocking failed (fd={}, errno={}, error={})", m_fd, errno, std::strerror(errno));
        ::close(m_fd);
        m_fd = -1;
        return false;
    }

    LOG_DEBUG("UDP socket opened (fd={})", m_fd);
    return true;
}

void UdpSocket::close()
{
    if (m_fd >= 0)
    {
        ::close(m_fd);
        m_fd = -1;
    }
}

int UdpSocket::fd() const
{
    return m_fd;
}

bool UdpSocket::setNonBlocking(int fd)
{
    const int flags = ::fcntl(fd, F_GETFL, 0);
    if (flags < 0)
        return false;

    return ::fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

}
