#pragma once

#include <nlohmann/json.hpp>

#include <string>

namespace pz::mgmtd::settings
{
extern const char* const kSettingsScopes[2];
extern const char* const kHiddenDomains[2];

bool validateCommitShape(const std::string& scopeName, const std::string& domain, const nlohmann::json& values,
                         std::string& error);

bool validateCommitRefs(const std::string& scopeName, const std::string& domain, const nlohmann::json& values,
                        std::string& error);

}
