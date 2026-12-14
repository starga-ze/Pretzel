#pragma once

#include "service/reload/ReloadEvent.h"

namespace pz::apid
{

class ApidServiceManager;

class ReloadService
{
public:
    ReloadService() = default;
    ~ReloadService() = default;

    void handleEvent(ApidServiceManager& serviceManager, const ReloadEvent& event);
};

}
