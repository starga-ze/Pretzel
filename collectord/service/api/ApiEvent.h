#pragma once

#include "event/CollectordEvent.h"
#include "ipc/IpcMessage.h"

#include <cstdint>
#include <memory>

namespace pz::collectord
{

enum class ApiEventType : std::uint32_t
{
    Unknown = 0,
    RunKeygenTest = 1,
    RunEndpointTest = 2,
    RunSaseTest = 3,
    ReceiveKeyState = 4,
    Setup = 5,
    RunPeriodic = 6,
    RunTlsProbe = 7,
    StoreSaseKey = 8,
    StoreCredential = 9,
    RefreshAiModels = 10,
    ReceiveAiKeyState = 11,
    RunSaseCall = 12,
    RunCollectionNow = 13,
};

class ApiEvent final : public CollectordEvent
{
public:
    explicit ApiEvent(ApiEventType type);

    ApiEvent(ApiEventType type, std::unique_ptr<pz::ipc::IpcMessage> message);

    void dispatch(CollectordServiceManager& serviceManager) override;

    ApiEventType type() const;
    const pz::ipc::IpcMessage* message() const;
    std::unique_ptr<pz::ipc::IpcMessage> takeMessage();

private:
    ApiEventType m_type{ApiEventType::Unknown};
    std::unique_ptr<pz::ipc::IpcMessage> m_message;
};

}
