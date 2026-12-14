#pragma once

#include "event/EventFactory.h"
#include "event/MgmtdEvent.h"
#include "grpc/GrpcProtocol.h"

#include "http/HttpMessage.h"

#include <cstdint>
#include <memory>
#include <string>

namespace pz::mgmtd
{

class MgmtdEventFactory final : public pz::event::EventFactory<MgmtdEvent, MgmtdEventDomain>
{
public:
    MgmtdEventFactory() = default;
    ~MgmtdEventFactory() override = default;

    std::unique_ptr<MgmtdEvent> create() override;
    std::unique_ptr<MgmtdEvent> create(std::unique_ptr<pz::ipc::IpcMessage> msg) override;
    std::unique_ptr<MgmtdEvent> create(MgmtdEventDomain domain, std::uint32_t type) override;

    std::unique_ptr<MgmtdEvent> create(pz::http::HttpRequest request, pz::http::SessionId id);
    std::unique_ptr<MgmtdEvent> create(GrpcCmd cmd, std::uint32_t ticket, std::string json);
};

}
