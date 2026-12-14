#include "service/reload/ReloadService.h"

#include "core/Core.h"
#include "util/Logger.h"

namespace pz::collectord
{

void ReloadService::handleEvent(CollectordServiceManager&, const ReloadEvent& event)
{
    if (event.type() != ReloadEventType::ReceiveConfigReload)
    {
        return;
    }

    LOG_INFO("Config apply received; restarting collectord to load the new config");
    pz::core::Core::scheduleReload();
}

}
