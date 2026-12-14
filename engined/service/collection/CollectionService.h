#pragma once

#include "service/collection/CollectionEvent.h"

#include <chrono>
#include <string>

namespace pz::engined
{

class EnginedServiceManager;

class CollectionService
{
public:
    CollectionService() = default;
    ~CollectionService() = default;

    void handleEvent(EnginedServiceManager& serviceManager, const CollectionEvent& event);

private:
    void onSample(const CollectionEvent& event);
    void storeSample(const std::string& payloadJson);

    void pruneIfDue();
    void prune();

    std::chrono::steady_clock::time_point m_lastPrune{std::chrono::steady_clock::now()};
};

}
