#pragma once

#include "event/MgmtdEvent.h"
#include "http/HttpMessage.h"
#include "ipc/IpcMessage.h"

#include <cstdint>
#include <memory>
#include <string>

namespace pz::mgmtd
{
enum class WebEventType : std::uint32_t
{
    Unknown = 0,
    Http = 1,
    Ipc = 2,
    Grpc = 3,
};

enum class WebIpcEventType : std::uint32_t
{
    Unknown = 0,
    TopologyResponse = 1,
    SettingsCommitStatus = 2,
    ApiConnectorTestResponse = 3,
    AiModelUpdateResponse = 7,
};

enum class WebGrpcEventType : std::uint32_t
{
    Unknown = 0,
    ChatResponse = 1,
    CorpusStatusResponse = 3,
    CorpusRefreshProgress = 4,
    CorpusDocumentList = 5,
    BenchtestResponse = 6,
    BenchtestRunProgress = 7,
    ModelListResponse = 8,
    CorpusExceptionList = 9,
};

class WebEvent final : public MgmtdEvent
{
public:
    WebEvent(pz::http::HttpRequest request, pz::http::SessionId sessionId);
    WebEvent(WebIpcEventType ipcType, std::unique_ptr<pz::ipc::IpcMessage> message);
    WebEvent(WebGrpcEventType grpcType, std::uint32_t ticket, std::string json);

    void dispatch(MgmtdServiceManager& serviceManager) override;

    WebEventType type() const;

    const pz::http::HttpRequest& request() const;
    pz::http::SessionId sessionId() const;

    WebIpcEventType ipcType() const;
    const pz::ipc::IpcMessage* message() const;

    WebGrpcEventType grpcType() const;
    std::uint32_t ticket() const;
    const std::string& json() const;

    std::string takeJson();

private:
    WebEventType m_type{WebEventType::Unknown};

    pz::http::HttpRequest m_request;
    pz::http::SessionId m_sessionId{0};

    WebIpcEventType m_ipcType{WebIpcEventType::Unknown};
    std::unique_ptr<pz::ipc::IpcMessage> m_message;

    WebGrpcEventType m_grpcType{WebGrpcEventType::Unknown};
    std::uint32_t m_ticket{0};
    std::string m_json;
};

}
