#pragma once

#include <nlohmann/json_fwd.hpp>

#include <cstdint>

namespace pz::collectord
{

class ApiService;
class CollectordServiceManager;

class CredentialController
{
public:
    void runKeygenTest(ApiService& api, CollectordServiceManager& sm, std::uint32_t seqNo, const nlohmann::json& input);

    void runTlsProbe(CollectordServiceManager& sm, std::uint32_t seqNo, const nlohmann::json& input);

    void storeCredential(ApiService& api, CollectordServiceManager& sm, std::uint32_t seqNo,
                         const nlohmann::json& input);
};

}
