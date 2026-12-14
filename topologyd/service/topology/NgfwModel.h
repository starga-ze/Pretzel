#pragma once

#include <nlohmann/json.hpp>

#include <string>
#include <vector>

namespace pz::topologyd::ngfw
{
enum class IfRole
{
    Wan,
    Edge,
    Lan,
    Loopback,
    Tunnel,
    Unknown,
};

const char* ifRoleName(IfRole r);

struct PortUse
{
    bool defaultRoute{false};
    bool vpn{false};
    bool globalProtect{false};
    bool anotherWayOut{false};
};

IfRole interfaceRole(const std::string& name, const std::vector<std::string>& addresses, const PortUse& use);

bool hasPublicAddress(const std::vector<std::string>& addresses);

bool isPrivateV4(const std::string& cidrOrIp);

enum class PeerKind
{
    ServiceConnection,
    RemoteNetwork,
    External,
    Unknown,
};

const char* peerKindName(PeerKind k);

struct Peer
{
    PeerKind kind{PeerKind::Unknown};
    std::string addr;
    std::string label;
    std::string region;
    std::string tenant;
};

Peer classifyPeer(const std::string& addr);

std::string resourcePath(const nlohmann::json& endpoint);

nlohmann::json fromConfigXml(const std::string& body);

std::string wholeEntries(const std::string& cutBody);

nlohmann::json entriesOf(const nlohmann::json& doc);

std::string str(const nlohmann::json& o, const char* key);

std::vector<std::string> interfaceAddresses(const nlohmann::json& entry);

std::string interfaceMode(const nlohmann::json& entry);

std::string adminState(const nlohmann::json& entry);

struct IkeGateway
{
    std::string name;
    std::string interfaceName;
    std::string localIp;
    Peer peer;
    std::string version;
};

std::vector<IkeGateway> readIkeGateways(const nlohmann::json& doc);

struct GpPortal
{
    std::string name;
    std::string interfaceName;
    std::string localIp;
    std::vector<std::string> gateways;
};

std::vector<GpPortal> readGpPortals(const nlohmann::json& doc);

struct GpGateway
{
    std::string name;
    std::string interfaceName;
    std::string localIp;
    bool tunnelMode{false};
    std::vector<std::string> pools;
    std::string tunnelInterface;
    bool everything{true};
    std::vector<std::string> access;
};

std::vector<GpGateway> readGpGateways(const nlohmann::json& doc);

}
