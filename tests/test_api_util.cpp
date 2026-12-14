#include "service/api/ApiUtil.h"

#include "algorithm/Base64.h"

#include <gtest/gtest.h>

#include <chrono>
#include <string>

using namespace pz::collectord;
using json = nlohmann::json;

namespace
{

std::string headerValue(const pz::http::ClientRequest& req, const std::string& name)
{
    for (const auto& [k, v] : req.headers)
    {
        if (k == name)
            return v;
    }
    return {};
}

pz::http::ClientResponse keygenResponse(int status, std::string body)
{
    pz::http::ClientResponse res;
    res.tlsOk = true;
    res.pinMatched = true;
    res.requestSent = true;
    res.status = status;
    res.body = std::move(body);
    res.fingerprint = "AA:BB:CC";
    return res;
}

TestTarget ngfwTarget()
{
    TestTarget t;
    t.host = "10.0.0.1";
    t.port = 443;
    t.fingerprint = "AA:BB:CC:DD";
    t.username = "admin";
    t.password = "pa55w0rd";
    return t;
}

}

TEST(ApiUtilSplitHostPath, FallsBackToBothDefaultsOnlyForAnEmptyInput)
{
    const auto hp = splitHostPath("", kSaseAuthHost, kSaseTokenPath);
    EXPECT_EQ(kSaseAuthHost, hp.host);
    EXPECT_EQ(kSaseTokenPath, hp.path);
    EXPECT_EQ(443, hp.port);
}

TEST(ApiUtilSplitHostPath, SplitsAFullUrl)
{
    const auto hp = splitHostPath("https://auth.example.com/oauth2/token", kSaseAuthHost, kSaseTokenPath);
    EXPECT_EQ("auth.example.com", hp.host);
    EXPECT_EQ("/oauth2/token", hp.path);
    EXPECT_EQ(443, hp.port);
}

TEST(ApiUtilSplitHostPath, AcceptsABareHostAndPathWithNoScheme)
{
    const auto withScheme = splitHostPath("https://auth.example.com/x", kSaseAuthHost, kSaseTokenPath);
    const auto without = splitHostPath("auth.example.com/x", kSaseAuthHost, kSaseTokenPath);

    EXPECT_EQ(withScheme.host, without.host);
    EXPECT_EQ(withScheme.path, without.path);
    EXPECT_EQ(withScheme.port, without.port);
}

TEST(ApiUtilSplitHostPath, AHostWithNoPathGetsRootRatherThanTheDefaultPath)
{
    const auto hp = splitHostPath("auth.example.com", kSaseAuthHost, kSaseTokenPath);
    EXPECT_EQ("auth.example.com", hp.host);
    EXPECT_EQ("/", hp.path);
}

TEST(ApiUtilSplitHostPath, ReadsAnExplicitPort)
{
    const auto hp = splitHostPath("https://auth.example.com:8443/token", kSaseAuthHost, kSaseTokenPath);
    EXPECT_EQ("auth.example.com", hp.host);
    EXPECT_EQ(8443, hp.port);
    EXPECT_EQ("/token", hp.path);
}

TEST(ApiUtilSplitHostPath, KeepsTheQueryStringWithThePath)
{
    const auto hp = splitHostPath("https://dev.example.com/api/?type=op&cmd=x", kSaseAuthHost, kSaseTokenPath);
    EXPECT_EQ("dev.example.com", hp.host);
    EXPECT_EQ("/api/?type=op&cmd=x", hp.path);
}

TEST(ApiUtilSplitHostPath, LeavesANonNumericPortAttachedToTheHostAndKeepsTheDefault)
{
    const auto hp = splitHostPath("https://auth.example.com:abc/token", kSaseAuthHost, kSaseTokenPath);
    EXPECT_EQ("auth.example.com:abc", hp.host);
    EXPECT_EQ(443, hp.port);
}

TEST(ApiUtilOAuthRequest, TargetsTheHostAndPathItWasGiven)
{
    const auto hp = splitHostPath("", kSaseAuthHost, kSaseTokenPath);
    const auto req = buildOAuthTokenRequest(hp, "cid", "csecret", "1963594622");

    EXPECT_EQ(kSaseAuthHost, req.host);
    EXPECT_EQ(kSaseTokenPath, req.target);
    EXPECT_EQ(443, req.port);
    EXPECT_EQ("POST", req.method);
}

TEST(ApiUtilOAuthRequest, VerifiesTheCaChainRatherThanPinningACertificate)
{
    const auto req = buildOAuthTokenRequest(splitHostPath("", kSaseAuthHost, kSaseTokenPath), "cid", "cs", "tsg");

    EXPECT_TRUE(req.verifyCa);
    EXPECT_TRUE(req.expectedFingerprint.empty());
}

TEST(ApiUtilOAuthRequest, CarriesTheCredentialAsHttpBasic)
{
    const auto req = buildOAuthTokenRequest(splitHostPath("", kSaseAuthHost, kSaseTokenPath), "the-id", "the-secret",
                                            "tsg");

    EXPECT_EQ("Basic " + pz::algorithm::base64Encode(std::string("the-id:the-secret")),
              headerValue(req, "Authorization"));
    EXPECT_EQ("application/x-www-form-urlencoded", headerValue(req, "Content-Type"));
}

TEST(ApiUtilOAuthRequest, AsksForClientCredentialsScopedToTheTenant)
{
    const auto req = buildOAuthTokenRequest(splitHostPath("", kSaseAuthHost, kSaseTokenPath), "cid", "cs",
                                            "1963594622");
    EXPECT_EQ("grant_type=client_credentials&scope=tsg_id:1963594622", req.body);
}

TEST(ApiUtilOAuthRequest, PercentEncodesATenantIdThatWouldOtherwiseBreakTheForm)
{
    const auto req = buildOAuthTokenRequest(splitHostPath("", kSaseAuthHost, kSaseTokenPath), "cid", "cs", "a&b=c");
    EXPECT_EQ("grant_type=client_credentials&scope=tsg_id:a%26b%3Dc", req.body);
}

TEST(ApiUtilStepJson, IsAnOkFlagAndADetailString)
{
    const auto ok = stepJson(true, "TLS established, certificate pinned");
    EXPECT_TRUE(ok["ok"].get<bool>());
    EXPECT_EQ("TLS established, certificate pinned", ok["detail"].get<std::string>());

    const auto bad = stepJson(false, "");
    EXPECT_FALSE(bad["ok"].get<bool>());
    EXPECT_EQ("", bad["detail"].get<std::string>());
}

TEST(ApiUtilParseTarget, DefaultsToPort443AndNgfw)
{
    const auto t = parseTestTarget(json{{"target", "10.0.0.1"}});
    EXPECT_EQ("10.0.0.1", t.host);
    EXPECT_EQ(443, t.port);
    EXPECT_EQ("ngfw", t.deviceType);
}

TEST(ApiUtilParseTarget, SplitsAnExplicitPortOffTheTarget)
{
    const auto t = parseTestTarget(json{{"target", "10.0.0.1:8443"}});
    EXPECT_EQ("10.0.0.1", t.host);
    EXPECT_EQ(8443, t.port);
}

TEST(ApiUtilParseTarget, LeavesABracketedIpv6LiteralAlone)
{
    const auto t = parseTestTarget(json{{"target", "[fe80::1]"}});
    EXPECT_EQ("[fe80::1]", t.host);
    EXPECT_EQ(443, t.port);
}

TEST(ApiUtilParseTarget, LeavesAnUnbracketedIpv6LiteralAloneToo)
{
    const auto t = parseTestTarget(json{{"target", "fe80::1"}});
    EXPECT_EQ("fe80::1", t.host);
    EXPECT_EQ(443, t.port);
}

TEST(ApiUtilParseTarget, ReadsCredentialsFromTheSecretsObject)
{
    const auto t = parseTestTarget(json{{"target", "10.0.0.1"},
                                        {"secrets", {{"username", "admin"}, {"password", "pa55"}}}});
    EXPECT_EQ("admin", t.username);
    EXPECT_EQ("pa55", t.password);
}

TEST(ApiUtilParseTarget, FallsBackToATopLevelUsernameWhenSecretsOmitsOne)
{
    const auto t = parseTestTarget(json{{"target", "10.0.0.1"}, {"username", "legacy-admin"}});
    EXPECT_EQ("legacy-admin", t.username);
    EXPECT_EQ("", t.password);
}

TEST(ApiUtilParseTarget, SurvivesASecretsFieldThatIsNotAnObject)
{
    for (const json secrets : {json("a string"), json(42), json::array({1, 2}), json(nullptr)})
    {
        json body{{"target", "10.0.0.1"}, {"username", "fallback"}};
        body["secrets"] = secrets;

        TestTarget t;
        ASSERT_NO_THROW(t = parseTestTarget(body)) << secrets.dump();
        EXPECT_EQ("fallback", t.username) << secrets.dump();
    }
}

TEST(ApiUtilParseTarget, TakesTheKeygenEndpointFromEitherFieldName)
{
    EXPECT_EQ("/api/?type=keygen", parseTestTarget(json{{"keygen_endpoint", "/api/?type=keygen"}}).keygenEndpoint);
    EXPECT_EQ("/api/", parseTestTarget(json{{"endpoint", "/api/"}}).keygenEndpoint);

    const auto both = parseTestTarget(json{{"keygen_endpoint", "/keygen"}, {"endpoint", "/other"}});
    EXPECT_EQ("/keygen", both.keygenEndpoint);
}

TEST(ApiUtilParseTarget, CarriesThePinAndTheProfileOid)
{
    const auto t = parseTestTarget(json{{"target", "10.0.0.1"},
                                        {"fingerprint", "AA:BB:CC"},
                                        {"api_key_oid", "key-1"},
                                        {"device_type", "sase"}});
    EXPECT_EQ("AA:BB:CC", t.fingerprint);
    EXPECT_EQ("key-1", t.authProfileOid);
    EXPECT_EQ("sase", t.deviceType);
}

TEST(ApiUtilParseTarget, AnEmptyPayloadYieldsAnEmptyTargetRatherThanThrowing)
{
    TestTarget t;
    ASSERT_NO_THROW(t = parseTestTarget(json::object()));
    EXPECT_TRUE(t.host.empty());
    EXPECT_EQ(443, t.port);
    EXPECT_EQ("ngfw", t.deviceType);
}

TEST(ApiUtilBaseRequest, CarriesTheTargetAndItsPin)
{
    const auto req = baseRequest(ngfwTarget());

    EXPECT_EQ("10.0.0.1", req.host);
    EXPECT_EQ(443, req.port);
    EXPECT_EQ("AA:BB:CC:DD", req.expectedFingerprint);
    EXPECT_FALSE(req.verifyCa) << "a customer device is pinned, not chain-verified";
    EXPECT_EQ(std::chrono::seconds(10), req.timeout);
}

TEST(ApiUtilBaseRequest, AnUnpinnedTargetProducesAnEmptyPinSoTheFirstContactSendsNothing)
{
    auto t = ngfwTarget();
    t.fingerprint.clear();

    EXPECT_TRUE(baseRequest(t).expectedFingerprint.empty());
}

TEST(ApiUtilXml, ExtractsTheContentBetweenTheTags)
{
    EXPECT_EQ("LUFRPT1", extractXmlTag("<response status=\"success\"><result><key>LUFRPT1</key></result></response>",
                                       "key"));
}

TEST(ApiUtilXml, ReturnsEmptyWhenEitherTagIsMissing)
{
    EXPECT_EQ("", extractXmlTag("<response><result/></response>", "key"));
    EXPECT_EQ("", extractXmlTag("<key>unterminated", "key"));
    EXPECT_EQ("", extractXmlTag("", "key"));
}

TEST(ApiUtilXml, TakesTheFirstOccurrence)
{
    EXPECT_EQ("one", extractXmlTag("<k>one</k><k>two</k>", "k"));
}

TEST(ApiUtilXml, DoesNotMatchATagThatMerelyStartsTheSameWay)
{
    EXPECT_EQ("", extractXmlTag("<keyring>not-a-key</keyring>", "key"));
}

TEST(ApiUtilXml, ErrorMessageUsesTheDevicesOwnWordsWhenItSuppliesThem)
{
    EXPECT_EQ("Invalid credentials.", xmlErrorMessage("<response status=\"error\"><msg>Invalid credentials.</msg>"
                                                      "</response>"));
}

TEST(ApiUtilXml, ErrorMessageFallsBackWhenTheDeviceSaysNothingUseful)
{
    EXPECT_EQ("device rejected the request", xmlErrorMessage("<response status=\"error\"/>"));
    EXPECT_EQ("device rejected the request", xmlErrorMessage(""));
    EXPECT_EQ("device rejected the request", xmlErrorMessage("<response><msg></msg></response>"));
}

TEST(ApiUtilXml, ErrorMessageKeepsTheWordsAndDropsTheLineElements)
{
    EXPECT_EQ("show -> bogus is unexpected second",
              xmlErrorMessage("<response status=\"error\"><msg><line>show -> bogus is unexpected</line>"
                              "<line>second</line></msg></response>"));
}

TEST(ApiUtilKeygenRequest, UsesThePanOsDefaultPathWhenNoneIsConfigured)
{
    auto t = ngfwTarget();
    t.keygenEndpoint.clear();

    EXPECT_EQ("/api/?type=keygen&user=admin&password=pa55w0rd", buildKeygenRequest(t).target);
}

TEST(ApiUtilKeygenRequest, AppendsWithAQuestionMarkWhenTheEndpointHasNoQuery)
{
    auto t = ngfwTarget();
    t.keygenEndpoint = "/api/keygen";

    EXPECT_EQ("/api/keygen?user=admin&password=pa55w0rd", buildKeygenRequest(t).target);
}

TEST(ApiUtilKeygenRequest, AppendsWithAnAmpersandWhenTheEndpointAlreadyHasAQuery)
{
    auto t = ngfwTarget();
    t.keygenEndpoint = "/api/?type=keygen&vsys=vsys1";

    EXPECT_EQ("/api/?type=keygen&vsys=vsys1&user=admin&password=pa55w0rd", buildKeygenRequest(t).target);
}

TEST(ApiUtilKeygenRequest, PercentEncodesCredentialsThatWouldOtherwiseSplitTheQuery)
{
    auto t = ngfwTarget();
    t.keygenEndpoint.clear();
    t.username = "adm in";
    t.password = "p&w=rd";

    const auto req = buildKeygenRequest(t);
    EXPECT_NE(std::string::npos, req.target.find("user=adm%20in"));
    EXPECT_NE(std::string::npos, req.target.find("password=p%26w%3Drd"));
}

TEST(ApiUtilKeygenRequest, KeepsThePinFromTheBaseRequest)
{
    EXPECT_EQ("AA:BB:CC:DD", buildKeygenRequest(ngfwTarget()).expectedFingerprint);
}

TEST(ApiUtilReadKeygenKey, ReturnsTheIssuedKeyAndRecordsBothSteps)
{
    json out;
    const std::string key =
        readKeygenKey(keygenResponse(200, "<response status=\"success\"><result><key>LUFRPT1abc</key></result>"
                                          "</response>"),
                      true, out);

    EXPECT_EQ("LUFRPT1abc", key);
    EXPECT_TRUE(out["steps"]["tls"]["ok"].get<bool>());
    EXPECT_TRUE(out["steps"]["auth"]["ok"].get<bool>());
}

TEST(ApiUtilReadKeygenKey, StopsAtTheTlsStepWhenTheHandshakeFailed)
{
    pz::http::ClientResponse res;
    res.error = "connect: Connection refused";

    json out;
    EXPECT_EQ("", readKeygenKey(res, true, out));
    EXPECT_FALSE(out["steps"]["tls"]["ok"].get<bool>());
    EXPECT_FALSE(out["steps"].contains("auth")) << "no credential was sent, so there is no auth step to report";
}

TEST(ApiUtilReadKeygenKey, StopsAtTheTlsStepOnAFirstContactThatWasNotYetTrusted)
{
    pz::http::ClientResponse res;
    res.tlsOk = true;
    res.fingerprint = "AA:BB:CC";

    json out;
    EXPECT_EQ("", readKeygenKey(res, false, out));
    EXPECT_FALSE(out["steps"]["tls"]["ok"].get<bool>());
    EXPECT_FALSE(out["fingerprint_trusted"].get<bool>());
    EXPECT_EQ("AA:BB:CC", out["fingerprint"].get<std::string>()) << "the operator needs the pin to confirm";
}

TEST(ApiUtilReadKeygenKey, SurfacesTheDevicesOwnRejectionMessage)
{
    json out;
    EXPECT_EQ("", readKeygenKey(keygenResponse(403, "<response status=\"error\"><msg>Invalid credentials.</msg>"
                                                    "</response>"),
                                true, out));

    EXPECT_FALSE(out["steps"]["auth"]["ok"].get<bool>());
    EXPECT_EQ("Invalid credentials.", out["message"].get<std::string>());
    EXPECT_NE(std::string::npos, out["steps"]["auth"]["detail"].get<std::string>().find("403"));
}

TEST(ApiUtilReadKeygenKey, TreatsA200WithNoKeyAsAFailure)
{
    json out;
    EXPECT_EQ("", readKeygenKey(keygenResponse(200, "<response status=\"error\"><msg>User not allowed</msg>"
                                                    "</response>"),
                                true, out));

    EXPECT_FALSE(out["steps"]["auth"]["ok"].get<bool>());
    EXPECT_EQ("User not allowed", out["message"].get<std::string>());
}
