#include "router/TopologydTxRouter.h"
#include "ipc/IpcClientHandler.h"
#include "util/Logger.h"

namespace pz::topologyd
{

TopologydTxRouter::TopologydTxRouter(pz::ipc::IpcClientHandler* ipcClientHandler) : m_ipcClientHandler(ipcClientHandler)
{
}

void TopologydTxRouter::handleIpcMessage(std::unique_ptr<pz::ipc::IpcMessage> msg)
{
    if (!msg)
    {
        LOG_WARN("IPC send dropped: message is null");
        return;
    }

    if (!m_ipcClientHandler)
    {
        LOG_ERROR("IPC send dropped: IPC client handler is not wired");
        return;
    }

    m_ipcClientHandler->egress(std::move(msg));
}

}
