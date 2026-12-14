#pragma once

#include "util/LogThrottle.h"

#include "service/probe/ProbeEvent.h"

#include <chrono>
#include <memory>

namespace pz::engined
{

class EnginedServiceManager;
class EnginedEventFactory;

class ProbeService
{
public:
    explicit ProbeService(EnginedEventFactory* eventFactory);
    ~ProbeService() = default;

    void start();

    std::unique_ptr<EnginedEvent> schedule(std::chrono::steady_clock::time_point now);

    void handleEvent(EnginedServiceManager& serviceManager, const ProbeEvent& event);

private:
    EnginedEventFactory* m_eventFactory{nullptr};

    void sendProbeRequest(EnginedServiceManager& serviceManager);
    void onProbeResult(EnginedServiceManager& serviceManager, const ProbeEvent& event);

    void onSaseHealthResult(EnginedServiceManager& serviceManager, const ProbeEvent& event);

    void projectInventory();

    bool m_pending{false};
    pz::util::FailureLatch m_timeoutLatch;
    std::chrono::steady_clock::time_point m_lastPollAt{};
    std::chrono::steady_clock::time_point m_requestedAt{};
};

}
