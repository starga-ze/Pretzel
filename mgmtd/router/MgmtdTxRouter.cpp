#include "router/MgmtdTxRouter.h"

#include "util/Logger.h"

namespace pz::mgmtd
{

MgmtdTxRouter::MgmtdTxRouter(pz::ipc::IpcClientHandler* ipcClientHandler, pz::http::HttpHandler* httpHandler,
                             GrpcClientHandler* grpcClientHandler)
    : m_ipcClientHandler(ipcClientHandler), m_httpHandler(httpHandler),
      m_grpcClientHandler(grpcClientHandler)
{
}

void MgmtdTxRouter::handleIpcMessage(std::unique_ptr<pz::ipc::IpcMessage> msg)
{
    if (!msg)
    {
        LOG_WARN("IPC send dropped: message is null");
        return;
    }

    if (!m_ipcClientHandler)
    {
        LOG_DEBUG("IPC send dropped: mgmtd is running without IPC (cmd={})",
                  pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()));
        return;
    }

    m_ipcClientHandler->egress(std::move(msg));
}

void MgmtdTxRouter::handleHttpMessage(pz::http::HttpResponse response, pz::http::SessionId id)
{
    if (!m_httpHandler)
    {
        LOG_ERROR("HTTP response dropped: HTTP handler is not wired");
        return;
    }

    m_httpHandler->egress(std::move(response), id);
}

void MgmtdTxRouter::handleGrpcMessage(GrpcMessage message)
{
    if (!m_grpcClientHandler)
    {
        LOG_ERROR("gRPC request dropped: pretzel-ai client is not wired");
        return;
    }

    m_grpcClientHandler->egress(std::move(message));
}

}
