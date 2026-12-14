#pragma once

#include "service/api/controller/ConnectorTest.h"

#include "http/HttpClient.h"

#include <nlohmann/json.hpp>

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>

namespace pz::collectord
{

class CollectordServiceManager;

inline constexpr const char* kSaseAuthHost = "auth.apps.paloaltonetworks.com";
inline constexpr const char* kSaseTokenPath = "/oauth2/access_token";

struct HostPath
{
    std::string host;
    std::uint16_t port{443};
    std::string path{"/"};
};

HostPath splitHostPath(const std::string& urlish, const std::string& defaultHost, const std::string& defaultPath);

pz::http::ClientRequest buildOAuthTokenRequest(const HostPath& hp, const std::string& clientId,
                                               const std::string& clientSecret, const std::string& tsgId);

nlohmann::json stepJson(bool ok, std::string detail);

TestTarget parseTestTarget(const nlohmann::json& body);

pz::http::ClientRequest baseRequest(const TestTarget& t);

bool recordTlsStep(const pz::http::ClientResponse& r, bool hadPin, nlohmann::json& out);

std::string extractXmlTag(const std::string& xml, const std::string& tag);
std::string xmlErrorMessage(const std::string& xml);

bool xmlRejected(const std::string& body);

pz::http::ClientRequest buildKeygenRequest(const TestTarget& t);

std::string readKeygenKey(const pz::http::ClientResponse& res, bool hadPin, nlohmann::json& out);

void sendTestResponse(CollectordServiceManager& sm, std::uint32_t seqNo, const nlohmann::json& out);

void sendApiCredentialState(CollectordServiceManager& sm, const std::string& keyOid, const std::string& id,
                            const std::string& pw, const std::string& key, const std::string& expiresAt, bool ok,
                            const std::string& note);

bool sendApiCredentialStore(CollectordServiceManager& sm, const std::string& keyOid, const std::string& id,
                            const std::string& pw);

void rejectTest(const std::shared_ptr<ConnectorTest>& ctx, const std::string& message);

inline constexpr std::size_t kMaxSampleBody = 512 * 1024;

nlohmann::json buildCollectionSample(const std::string& connectorOid, const std::string& endpointOid,
                                     const pz::http::ClientResponse& res, long long latencyMs,
                                     std::size_t maxBody);

}
