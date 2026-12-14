#pragma once

#include "event/MgmtdEvent.h"
#include "ipc/IpcMessage.h"

#include <cstdint>
#include <memory>

namespace pz::mgmtd
{
enum class AuthEventType : std::uint32_t
{
    Unknown = 0,
    ReceiveSamlAcsResponse = 1
};

class AuthEvent final : public MgmtdEvent
{
public:
    AuthEvent(AuthEventType type, std::unique_ptr<pz::ipc::IpcMessage> message);

    void dispatch(MgmtdServiceManager& serviceManager) override;

    AuthEventType type() const;
    const pz::ipc::IpcMessage* message() const;

private:
    AuthEventType m_type{AuthEventType::Unknown};
    std::unique_ptr<pz::ipc::IpcMessage> m_message;
};

}
