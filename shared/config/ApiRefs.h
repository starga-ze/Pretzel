#pragma once

#include <nlohmann/json_fwd.hpp>

#include <string>

namespace pz::config
{
bool checkApiReferences(const nlohmann::json& api, std::string& error);

}
