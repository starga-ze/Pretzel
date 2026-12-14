#pragma once

#include <nlohmann/json_fwd.hpp>

#include <cstdint>
#include <string>
#include <unordered_map>

namespace pz::collectord
{

class CollectordServiceManager;

class AiModelController
{
public:
    void refresh(CollectordServiceManager& sm, std::uint32_t seqNo, const nlohmann::json& input);

    void receiveKey(CollectordServiceManager& sm, std::uint32_t seqNo, const nlohmann::json& input);

private:
    std::unordered_map<std::uint32_t, std::string> m_pending;
};

}
