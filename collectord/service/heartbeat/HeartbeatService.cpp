#include "service/heartbeat/HeartbeatService.h"

#include "router/CollectordTxRouter.h"
#include "service/CollectordServiceManager.h"

#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"

#include "util/Logger.h"

namespace pz::collectord
{

void HeartbeatService::handleEvent(CollectordServiceManager& serviceManager, const HeartbeatEvent& event)
{
    switch (event.type())
    {
    case HeartbeatEventType::ReceiveHeartbeatRequest:
    {
        const auto* msg = event.message();
        if (!msg)
        {
            LOG_WARN("Heartbeat request dropped: event carries no message");
            return;
        }

        pz::ipc::IpcDaemon src = msg->getSrc();

        auto action = std::make_unique<HeartbeatAction>(HeartbeatActionType::SendHeartbeatResponse, src);

        serviceManager.postAction(std::move(action));
        break;
    }

    default:
        LOG_WARN("Heartbeat event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void HeartbeatService::handleAction(CollectordServiceManager& serviceManager, const HeartbeatAction& action)
{
    switch (action.type())
    {
    case HeartbeatActionType::SendHeartbeatResponse:
    {
        auto flag = pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Response);

        pz::ipc::IpcHeader header = pz::ipc::IpcHeader::build(pz::ipc::IpcDaemon::Collectord, action.dst(),
                                                              pz::ipc::IpcCmd::HeartbeatResponse, 0, flag);

        auto msg = std::make_unique<pz::ipc::IpcMessage>(std::move(header));

        LOG_TRACE("Heartbeat response sent (dst={})", pz::ipc::IpcProtocol::daemonToStr(action.dst()));

        serviceManager.txRouter().handleIpcMessage(std::move(msg));
        break;
    }

    default:
        LOG_WARN("Heartbeat action dropped: unhandled type (type={})", static_cast<std::uint32_t>(action.type()));
        break;
    }
}

}
