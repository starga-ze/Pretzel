#pragma once

#include <boost/asio/io_context.hpp>

#include <nlohmann/json.hpp>

#include <chrono>
#include <cstdint>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

namespace pz::collectord
{

class ApiService;
class CollectordServiceManager;
struct ConnectorTest;

class StatusController
{
public:
    explicit StatusController(boost::asio::io_context& ioc);

    void tick(std::chrono::steady_clock::time_point now, const ApiService& api, CollectordServiceManager& sm);

    void runSaseTest(ApiService& api, CollectordServiceManager& sm, std::uint32_t seqNo,
                     const nlohmann::json& input);

    void storeApiKey(ApiService& api, CollectordServiceManager& sm, std::uint32_t seqNo,
                     const nlohmann::json& input);

    std::vector<std::string> aliveTargets() const;
    std::vector<std::string> downTargets() const;

    const std::unordered_map<std::string, nlohmann::json>& egressResults() const;

private:
    void report(CollectordServiceManager& sm) const;

    boost::asio::io_context& m_ioc;
    std::chrono::steady_clock::time_point m_lastRun{};
    std::unordered_map<std::string, bool> m_result;
    std::unordered_map<std::string, bool> m_inFlight;
    std::unordered_map<std::string, nlohmann::json> m_egress;
};

}
