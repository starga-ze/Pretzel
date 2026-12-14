#pragma once

#include "service/advisory/AdvisoryEvent.h"

#include <string>

namespace pz::engined
{

class EnginedServiceManager;

class AdvisoryService
{
public:
    AdvisoryService() = default;
    ~AdvisoryService() = default;

    void handleEvent(EnginedServiceManager& serviceManager, const AdvisoryEvent& event);

private:
    void onUpdate(const AdvisoryEvent& event);
    void storeBatch(const std::string& payloadJson);
};

}
