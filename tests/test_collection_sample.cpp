#include "service/api/ApiUtil.h"

#include "http/HttpClient.h"

#include <gtest/gtest.h>
#include <nlohmann/json.hpp>

#include <string>

using nlohmann::json;
using pz::http::ClientResponse;
using pz::collectord::buildCollectionSample;

namespace
{

constexpr std::size_t kCap = 100;

ClientResponse okResponse()
{
    ClientResponse r;
    r.tlsOk = true;
    r.pinMatched = true;
    r.requestSent = true;
    r.status = 200;
    r.body = "<response status=\"success\"/>";
    return r;
}

json build(const ClientResponse& r, long long latencyMs = 42)
{
    return buildCollectionSample("conn-1", "ep-1", r, latencyMs, kCap);
}

}

TEST(CollectionSample, SuccessCarriesTheIdsStatusAndBody)
{
    const auto r = okResponse();
    const json s = build(r, 123);

    EXPECT_EQ(s.at("connector_oid"), "conn-1");
    EXPECT_EQ(s.at("endpoint_oid"), "ep-1");
    EXPECT_TRUE(s.at("ok").get<bool>());
    EXPECT_EQ(s.at("http_status").get<int>(), 200);
    EXPECT_EQ(s.at("latency_ms").get<long long>(), 123);
    EXPECT_EQ(s.at("bytes").get<std::size_t>(), r.body.size());
    EXPECT_FALSE(s.at("truncated").get<bool>());
    EXPECT_EQ(s.at("body"), r.body);
    EXPECT_FALSE(s.contains("error"));
}

TEST(CollectionSample, HttpErrorIsNotOkAndNamesTheStatus)
{
    auto r = okResponse();
    r.status = 403;
    r.body = "forbidden";
    const json s = build(r);

    EXPECT_FALSE(s.at("ok").get<bool>());
    EXPECT_EQ(s.at("http_status").get<int>(), 403);
    EXPECT_EQ(s.at("error"), "HTTP 403");
}

TEST(CollectionSample, Non200IsNotOkEvenAt201)
{
    auto r = okResponse();
    r.status = 201;
    EXPECT_FALSE(build(r).at("ok").get<bool>());
}

TEST(CollectionSample, TlsFailureOmitsStatusAndReportsTheError)
{
    ClientResponse r;
    r.tlsOk = false;
    r.requestSent = false;
    r.error = "connection refused";
    const json s = build(r);

    EXPECT_FALSE(s.at("ok").get<bool>());
    EXPECT_FALSE(s.contains("http_status"));
    EXPECT_EQ(s.at("error"), "connection refused");
}

TEST(CollectionSample, TlsFailureWithoutDetailFallsBackToAGenericMessage)
{
    ClientResponse r;
    r.tlsOk = false;
    r.requestSent = false;
    const json s = build(r);

    EXPECT_EQ(s.at("error"), "TLS handshake failed");
}

TEST(CollectionSample, PinGateRefusalIsDistinctFromATlsFailure)
{
    ClientResponse r;
    r.tlsOk = true;
    r.pinMatched = false;
    r.requestSent = false;
    const json s = build(r);

    EXPECT_FALSE(s.at("ok").get<bool>());
    EXPECT_FALSE(s.contains("http_status"));
    EXPECT_EQ(s.at("error"), "certificate not trusted — pin the device first");
}

TEST(CollectionSample, OversizedBodyIsTruncatedButBytesReportsTheFullSize)
{
    auto r = okResponse();
    r.body = std::string(kCap + 55, 'x');
    const json s = build(r);

    EXPECT_TRUE(s.at("truncated").get<bool>());
    EXPECT_EQ(s.at("body").get<std::string>().size(), kCap);
    EXPECT_EQ(s.at("bytes").get<std::size_t>(), r.body.size());
    EXPECT_TRUE(s.at("ok").get<bool>());
}

TEST(CollectionSample, BodyExactlyAtTheCapIsNotTruncated)
{
    auto r = okResponse();
    r.body = std::string(kCap, 'y');
    const json s = build(r);

    EXPECT_FALSE(s.at("truncated").get<bool>());
    EXPECT_EQ(s.at("body").get<std::string>().size(), kCap);
}

TEST(CollectionSample, AnXmlCommandTheDeviceRefusedIsAFailureDespiteThe200)
{
    auto r = okResponse();
    r.body = "<response status=\"error\" code=\"17\"><msg><line>bad command</line></msg></response>";
    const json s = build(r);

    EXPECT_FALSE(s.at("ok").get<bool>());
    EXPECT_EQ(s.at("http_status").get<int>(), 200);
    EXPECT_EQ(s.at("error"), "bad command");
    EXPECT_EQ(s.at("body"), r.body);
}

TEST(CollectionSample, AnUnconfiguredNodeIsAnAnswerNotAFailure)
{
    auto r = okResponse();
    r.body = "<response status=\"error\"><msg><line>No such node</line></msg></response>";
    EXPECT_TRUE(build(r).at("ok").get<bool>());
}

TEST(CollectionSample, OnlyTheXmlApisOwnRootIsReadForAnError)
{
    auto r = okResponse();
    r.body = R"({"note":"<response status=\"error\">"})";
    EXPECT_TRUE(build(r).at("ok").get<bool>());
}
