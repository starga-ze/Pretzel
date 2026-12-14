#pragma once

#include <nlohmann/json_fwd.hpp>

#include <cstdint>

namespace pz::collectord
{

class ApiService;
class CollectordServiceManager;

class SaseController
{
public:
    void runEndpointTest(ApiService& api, CollectordServiceManager& sm, std::uint32_t seqNo,
                         const nlohmann::json& input);

    void runCall(ApiService& api, CollectordServiceManager& sm, std::uint32_t seqNo,
                 const nlohmann::json& input);
};

}
