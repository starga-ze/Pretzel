#pragma once

#include <string>

namespace pz::mgmtd
{

class MgmtdServiceManager;

void pushAiConfig(MgmtdServiceManager& sm, const char* reason);

void pushAiConfig(MgmtdServiceManager& sm, const char* reason, const std::string& providerId,
                  const std::string& key);

}
