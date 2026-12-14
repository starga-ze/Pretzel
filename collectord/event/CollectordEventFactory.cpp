#include "event/CollectordEventFactory.h"

#include "service/advisory/AdvisoryEvent.h"
#include "service/api/ApiEvent.h"
#include "service/bootstrap/BootstrapEvent.h"
#include "service/heartbeat/HeartbeatEvent.h"
#include "service/reload/ReloadEvent.h"

#include "util/Logger.h"

namespace pz::collectord
{

std::unique_ptr<CollectordEvent> CollectordEventFactory::create()
{
    return nullptr;
}

std::unique_ptr<CollectordEvent> CollectordEventFactory::create(CollectordEventDomain domain, std::uint32_t type)
{
    switch (domain)
    {
    case CollectordEventDomain::Bootstrap:
        return std::make_unique<BootstrapEvent>(static_cast<BootstrapEventType>(type));

    case CollectordEventDomain::Heartbeat:
        return std::make_unique<HeartbeatEvent>(static_cast<HeartbeatEventType>(type));

    case CollectordEventDomain::Reload:
        return std::make_unique<ReloadEvent>(static_cast<ReloadEventType>(type));

    case CollectordEventDomain::Api:
        return std::make_unique<ApiEvent>(static_cast<ApiEventType>(type));

    case CollectordEventDomain::Advisory:
        return std::make_unique<AdvisoryEvent>(static_cast<AdvisoryEventType>(type));

    default:
        LOG_WARN("Event dropped: no factory for domain (domain={})", static_cast<std::uint32_t>(domain));
        return nullptr;
    }
}

std::unique_ptr<CollectordEvent> CollectordEventFactory::create(std::unique_ptr<pz::ipc::IpcMessage> msg)
{
    if (!msg)
    {
        LOG_DEBUG("IPC message ignored: null message");
        return nullptr;
    }

    switch (msg->getCmd())
    {
    case pz::ipc::IpcCmd::ServerHello:
        return std::make_unique<BootstrapEvent>(BootstrapEventType::ReceiveServerHello, std::move(msg));

    case pz::ipc::IpcCmd::RuntimeStart:
        return std::make_unique<BootstrapEvent>(BootstrapEventType::ReceiveRuntimeStart, std::move(msg));

    case pz::ipc::IpcCmd::HeartbeatRequest:
        return std::make_unique<HeartbeatEvent>(HeartbeatEventType::ReceiveHeartbeatRequest, std::move(msg));

    case pz::ipc::IpcCmd::ConfigApply:
        return std::make_unique<ReloadEvent>(ReloadEventType::ReceiveConfigReload);

    case pz::ipc::IpcCmd::ApiKeygenRequest:
        return std::make_unique<ApiEvent>(ApiEventType::RunKeygenTest, std::move(msg));

    case pz::ipc::IpcCmd::ApiEndpointTestRequest:
        return std::make_unique<ApiEvent>(ApiEventType::RunEndpointTest, std::move(msg));

    case pz::ipc::IpcCmd::ApiSaseTestRequest:
        return std::make_unique<ApiEvent>(ApiEventType::RunSaseTest, std::move(msg));

    case pz::ipc::IpcCmd::ApiTlsProbeRequest:
        return std::make_unique<ApiEvent>(ApiEventType::RunTlsProbe, std::move(msg));

    case pz::ipc::IpcCmd::ApiSaseKeyStoreRequest:
        return std::make_unique<ApiEvent>(ApiEventType::StoreSaseKey, std::move(msg));

    case pz::ipc::IpcCmd::ApiCredentialStoreRequest:
        return std::make_unique<ApiEvent>(ApiEventType::StoreCredential, std::move(msg));

    case pz::ipc::IpcCmd::ApiCredentialStateResponse:
        return std::make_unique<ApiEvent>(ApiEventType::ReceiveKeyState, std::move(msg));

    case pz::ipc::IpcCmd::AiModelUpdateRequest:
        return std::make_unique<ApiEvent>(ApiEventType::RefreshAiModels, std::move(msg));

    case pz::ipc::IpcCmd::AiCredentialStateResponse:
        return std::make_unique<ApiEvent>(ApiEventType::ReceiveAiKeyState, std::move(msg));

    case pz::ipc::IpcCmd::ApiSaseCallRequest:
        return std::make_unique<ApiEvent>(ApiEventType::RunSaseCall, std::move(msg));

    case pz::ipc::IpcCmd::ApiCollectionRunNow:
        return std::make_unique<ApiEvent>(ApiEventType::RunCollectionNow, std::move(msg));

    case pz::ipc::IpcCmd::AdvisoryRefreshRequest:
        return std::make_unique<AdvisoryEvent>(AdvisoryEventType::RunRefresh, std::move(msg));

    default:
        LOG_DEBUG("IPC message ignored: command not handled by collectord (cmd={})",
                  pz::ipc::IpcProtocol::cmdToStr(msg->getCmd()));
        return nullptr;
    }
}

}
