#pragma once

#include "event/EnginedEvent.h"
#include "ipc/IpcMessage.h"

#include <cstdint>
#include <memory>

namespace pz::engined
{

enum class CredentialEventType : std::uint32_t
{
    Unknown = 0,
    ReceiveStateUpdate = 1,
    ReceiveStateRequest = 2,
    ReceiveSaseApiKey = 3,
    ReceiveAiCredential = 4,
    ReceiveAiCredentialRequest = 5,
    ReceiveAiModels = 6,
};

class CredentialEvent final : public EnginedEvent
{
public:
    explicit CredentialEvent(CredentialEventType type);
    CredentialEvent(CredentialEventType type, std::unique_ptr<pz::ipc::IpcMessage> message);

    void dispatch(EnginedServiceManager& serviceManager) override;

    CredentialEventType type() const;
    const pz::ipc::IpcMessage* message() const;

private:
    CredentialEventType m_type{CredentialEventType::Unknown};
    std::unique_ptr<pz::ipc::IpcMessage> m_message;
};

}
