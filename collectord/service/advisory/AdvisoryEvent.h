#pragma once

#include "event/CollectordEvent.h"
#include "ipc/IpcMessage.h"

#include <cstdint>
#include <memory>

namespace pz::collectord
{

enum class AdvisoryEventType : std::uint32_t
{
    Unknown = 0,
    Setup = 1,
    RunRefresh = 2,
};

class AdvisoryEvent final : public CollectordEvent
{
public:
    explicit AdvisoryEvent(AdvisoryEventType type);
    AdvisoryEvent(AdvisoryEventType type, std::unique_ptr<pz::ipc::IpcMessage> message);

    void dispatch(CollectordServiceManager& serviceManager) override;

    AdvisoryEventType type() const;

private:
    AdvisoryEventType m_type{AdvisoryEventType::Unknown};
    std::unique_ptr<pz::ipc::IpcMessage> m_message;
};

}
