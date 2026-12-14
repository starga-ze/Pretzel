#pragma once

#include <nlohmann/json.hpp>

#include <cstdint>
#include <string>

namespace pz::collectord
{

class ApiService;
class CollectordServiceManager;

struct TestTarget
{
    std::string host;
    std::uint16_t port{443};
    std::string fingerprint;
    std::string username;
    std::string password;
    std::string keygenEndpoint;
    std::string authProfileOid;
    std::string deviceType{"ngfw"};
};

struct ConnectorTest
{
    ApiService* api{nullptr};
    CollectordServiceManager* sm{nullptr};
    std::uint32_t seqNo{0};
    TestTarget target;
    std::string mode;
    std::string keyOid;
    std::string expiresAt;
    nlohmann::json input;
    nlohmann::json out;
};

}
