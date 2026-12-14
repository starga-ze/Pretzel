#pragma once

#include <chrono>
#include <memory>
#include <string>
#include <vector>

namespace pz::http
{
struct ClientResponse;
}

namespace pz::collectord
{

struct ApiEndpoint;

class ApiService;
class CollectordServiceManager;

struct CollectorJob;

class ConnectorController
{
public:
    ConnectorController();
    ~ConnectorController();

    void start(CollectordServiceManager& sm, ApiService& api);

    void runNow(const std::string& connectorOid, const std::string& endpointOid);

private:
    void armJob(std::shared_ptr<CollectorJob> job, std::chrono::seconds delay);
    void collectOnce(std::shared_ptr<CollectorJob> job);
    void collectSaseOnce(std::shared_ptr<CollectorJob> job, const ApiEndpoint& ep, const std::string& token);
    void onResponse(std::shared_ptr<CollectorJob> job, std::chrono::steady_clock::time_point startedAt,
                    const pz::http::ClientResponse& res);

    std::vector<std::shared_ptr<CollectorJob>> m_jobs;
};

}
