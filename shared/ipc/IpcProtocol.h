#pragma once

#include <cstddef>
#include <cstdint>
#include <string>

namespace pz::ipc
{

inline constexpr std::uint8_t IPC_PROTOCOL_VERSION = 2;
inline constexpr std::size_t IPC_MAX_FRAME_SIZE = 1024 * 1024;

enum class IpcDaemon : std::uint8_t
{
    Unknown = 0,
    Ipcd = 1,
    Engined = 2,
    Authd = 3,
    Probed = 4,
    Collectord = 5,
    Topologyd = 6,
    Mgmtd = 7,
    Apid = 8,

    Broadcast = 255
};

enum class IpcCmd : std::uint16_t
{
    Unknown = 0,

    ClientHello = 1,
    ServerHello = 2,
    SyncRequest = 3,
    SyncResponse = 4,
    RuntimeReady = 5,
    RuntimeStart = 6,
    Error = 102,

    HeartbeatRequest = 104,
    HeartbeatResponse = 105,
    HeartbeatResult = 106,

    ConfigApply = 107,

    SettingsCommitRequest = 110,
    SettingsCommitResponse = 109,
    SettingsCommitStatus = 111,
    LocalUserUpdate = 114,

    ChatTurnStore = 141,

    ProbeRequest = 115,
    ProbeResult = 103,

    ScanRequest = 112,
    ScanResult = 113,

    AuthLoginRequest = 116,
    AuthLoginResponse = 117,
    AuthOidcStartRequest = 118,
    AuthOidcStartResponse = 119,
    AuthOidcCallbackRequest = 120,
    AuthOidcCallbackResponse = 121,
    AuthSamlStartRequest = 122,
    AuthSamlStartResponse = 123,
    AuthSamlAcsRequest = 124,
    AuthSamlAcsResponse = 125,

    ApiCredentialStateUpdate = 126,
    ApiKeygenRequest = 127,
    ApiConnectorTestResponse = 128,
    ApiEndpointTestRequest = 134,
    ApiSaseTestRequest = 135,
    ApiTlsProbeRequest = 136,
    ApiSaseKeyStoreRequest = 137,
    ApiCredentialStoreRequest = 138,
    ApiCredentialStateRequest = 129,
    ApiCredentialStateResponse = 130,
    ApiCollectionSample = 131,
    SaseApiKeyUpdate = 132,
    SaseHealthResult = 133,

    TopologyRequest = 139,
    TopologyResponse = 140,

    AiCredentialStateUpdate = 147,

    AiModelUpdateRequest = 148,
    AiModelUpdateResponse = 149,
    AiModelUpdate = 150,

    ApiSaseCallRequest = 153,

    ApiCollectionRunNow = 154,

    AiCredentialStateRequest = 151,
    AiCredentialStateResponse = 152,

    AdvisoryUpdate = 155,
    AdvisoryRefreshRequest = 156,
};

enum class CmdCategory : std::uint8_t
{
    Lifecycle,
    Config,
    Auth,
    DeviceOp,
    Write,
    Read,
};

enum class IpcFlag : std::uint8_t
{
    None = 0x00,
    Request = 0x01,
    Response = 0x02,
    Error = 0x04,
    Broadcast = 0x08
};

#pragma pack(push, 1)
struct IpcWireHeader
{
    std::uint8_t version;
    std::uint8_t src;
    std::uint8_t dst;
    std::uint8_t flags;
    std::uint16_t cmd;
    std::uint16_t reserved;
    std::uint32_t seqNo;
    std::uint32_t payloadLen;
};
#pragma pack(pop)

static_assert(sizeof(IpcWireHeader) == 16, "IpcWireHeader must be 16 bytes");

class IpcProtocol
{
public:
    static std::uint8_t toFlag(IpcFlag flag) noexcept;
    static std::uint8_t orFlag(IpcFlag lhs, IpcFlag rhs) noexcept;
    static bool hasFlag(std::uint8_t flags, IpcFlag flag) noexcept;

    static IpcWireHeader hostToNet(const IpcWireHeader& h) noexcept;
    static IpcWireHeader netToHost(const IpcWireHeader& h) noexcept;

    static const char* daemonToStr(IpcDaemon daemon) noexcept;
    static const char* cmdToStr(IpcCmd cmd) noexcept;
    static CmdCategory classify(IpcCmd cmd) noexcept;

    static bool isRoutingAllowed(IpcDaemon src, IpcDaemon dst, IpcCmd cmd) noexcept;

    static std::string flagsToStr(std::uint8_t flags);

    static IpcDaemon strToDaemon(const std::string& daemon) noexcept;
};

}
