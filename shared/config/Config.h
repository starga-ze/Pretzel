#pragma once

#include <cstdint>
#include <nlohmann/json.hpp>
#include <string>

namespace pz::config
{
namespace scope
{
constexpr const char* kGlobal = "global";
constexpr const char* kPretzel = "pretzel";
constexpr const char* kPretzelAi = "pretzel-ai";
}

class Config
{
public:
    static const nlohmann::json& section(const std::string& scopeName, const std::string& domain);

    static const nlohmann::json& scopeConfig(const std::string& scopeName);

    static nlohmann::json runningConfigRoot();

    static std::uint64_t runningConfigVersion();

    static bool preflight();

    static bool seedStore();

    static bool commitConfig(const nlohmann::json& fullRoot);

    static void invalidateConfigCache();
};

}
