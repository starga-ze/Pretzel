#include "service/reload/ReloadService.h"

#include "core/Core.h"
#include "util/Logger.h"

namespace pz::topologyd
{

void ReloadService::handleEvent(TopologydServiceManager&, const ReloadEvent& event)
{
    if (event.type() != ReloadEventType::ReceiveConfigReload)
    {
        return;
    }

    LOG_INFO("Config apply received; restarting topologyd to load the new config");
    pz::core::Core::scheduleReload();
}

}
