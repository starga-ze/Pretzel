#pragma once

#include "grpc/GrpcClientHandler.h"
#include "http/HttpHandler.h"
#include "http/HttpMessage.h"
#include "ipc/IpcClientHandler.h"
#include "ipc/IpcMessage.h"
#include "router/TxRouter.h"
#include "grpc/GrpcMessage.h"

#include <cstdint>
#include <string>

namespace pz::mgmtd
{

class MgmtdTxRouter : public pz::router::TxRouter
{
public:
    MgmtdTxRouter(pz::ipc::IpcClientHandler* ipcClientHandler, pz::http::HttpHandler* httpHandler,
                  GrpcClientHandler* grpcClientHandler);
    ~MgmtdTxRouter() override = default;

    void handleIpcMessage(std::unique_ptr<pz::ipc::IpcMessage> msg) override;

    void handleHttpMessage(pz::http::HttpResponse response, pz::http::SessionId id) override;

    void handleGrpcMessage(GrpcMessage message);

private:
    pz::ipc::IpcClientHandler* m_ipcClientHandler = nullptr;
    pz::http::HttpHandler* m_httpHandler = nullptr;
    GrpcClientHandler* m_grpcClientHandler = nullptr;
};

}
