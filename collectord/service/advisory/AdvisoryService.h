#pragma once

#include "service/advisory/AdvisoryEvent.h"

#include <chrono>
#include <memory>
#include <string>

namespace pz::http
{
struct ClientResponse;
}

namespace pz::collectord
{

class CollectordServiceManager;
class CollectordEventFactory;

struct AdvisoryRun;

class AdvisoryService
{
public:
    explicit AdvisoryService(CollectordEventFactory* eventFactory);
    ~AdvisoryService();

    std::unique_ptr<CollectordEvent> schedule(std::chrono::steady_clock::time_point now);

    void handleEvent(CollectordServiceManager& serviceManager, const AdvisoryEvent& event);

private:
    void start(CollectordServiceManager& sm);

    void runNow();

    void armRun(std::chrono::milliseconds delay);
    void fetchPage();
    void onPage(const pz::http::ClientResponse& res);
    void finishRun(const std::string& status, const std::string& error);
    void sendBatch(bool final, const std::string& status, const std::string& error);

    CollectordEventFactory* m_eventFactory{nullptr};
    bool m_setupDone{false};
    std::unique_ptr<AdvisoryRun> m_run;
};

}
