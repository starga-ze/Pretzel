#include "config/ApiRefs.h"

#include <gtest/gtest.h>
#include <nlohmann/json.hpp>

#include <string>

using nlohmann::json;
using pz::config::checkApiReferences;

namespace
{

json apiSection()
{
    return json{
        {"api_credentials", json::array({{{"oid", "key-1"}, {"name", "core-fw creds"}}})},
        {"endpoints", json::array({{{"oid", "ep-v10"}, {"name", "Addresses v10.2"},
                                    {"path", "/restapi/v10.2/Objects/Addresses"}}})},
        {"connectors", json::array({{{"oid", "conn-1"},
                                     {"name", "core-fw addresses"},
                                     {"object", "dev-1"},
                                     {"auth_profile", "key-1"},
                                     {"items", json::array({{{"endpoint", "ep-v10"},
                                                             {"poll_interval_sec", 60}}})}}})},
    };
}

}

TEST(ApiRefs, AcceptsASectionWhereEveryReferenceResolves)
{
    std::string error = "untouched";
    EXPECT_TRUE(checkApiReferences(apiSection(), error));
    EXPECT_EQ("untouched", error) << "error must not be written on success";
}

TEST(ApiRefs, AcceptsASectionWithNoConnectors)
{
    json api = apiSection();
    api["connectors"] = json::array();

    std::string error;
    EXPECT_TRUE(checkApiReferences(api, error));
}

TEST(ApiRefs, AcceptsAnEmptyOrMalformedSectionRatherThanCrashing)
{
    std::string error;
    EXPECT_TRUE(checkApiReferences(json::object(), error));
    EXPECT_TRUE(checkApiReferences(json::array(), error));
    EXPECT_TRUE(checkApiReferences(json("not an object"), error));
}

TEST(ApiRefs, RejectsDeletingAnEndpointAConnectorStillUses)
{
    json api = apiSection();
    api["endpoints"] = json::array();

    std::string error;
    EXPECT_FALSE(checkApiReferences(api, error));
    EXPECT_NE(std::string::npos, error.find("endpoint")) << error;
}

TEST(ApiRefs, RejectsDeletingAnApiKeyAConnectorStillUses)
{
    json api = apiSection();
    api["api_credentials"] = json::array();

    std::string error;
    EXPECT_FALSE(checkApiReferences(api, error));
    EXPECT_NE(std::string::npos, error.find("API key")) << error;
}

TEST(ApiRefs, NamesTheConnectorThatIsBlocking)
{
    json api = apiSection();
    api["endpoints"] = json::array();

    std::string error;
    ASSERT_FALSE(checkApiReferences(api, error));
    EXPECT_NE(std::string::npos, error.find("core-fw addresses")) << error;
}

TEST(ApiRefs, FallsBackToTheOidWhenTheConnectorHasNoName)
{
    json api = apiSection();
    api["endpoints"] = json::array();
    api["connectors"][0].erase("name");

    std::string error;
    ASSERT_FALSE(checkApiReferences(api, error));
    EXPECT_NE(std::string::npos, error.find("conn-1")) << error;
}

TEST(ApiRefs, SaysWhatToDoAboutIt)
{
    json api = apiSection();
    api["endpoints"] = json::array();

    std::string error;
    ASSERT_FALSE(checkApiReferences(api, error));
    EXPECT_NE(std::string::npos, error.find("remove that entry")) << error;
}

TEST(ApiRefs, RejectsAConnectorPointingAtAnUnknownEndpoint)
{
    json api = apiSection();
    api["connectors"][0]["items"][0]["endpoint"] = "ep-does-not-exist";

    std::string error;
    EXPECT_FALSE(checkApiReferences(api, error));
}

TEST(ApiRefs, RejectsAConnectorPointingAtAnUnknownApiKey)
{
    json api = apiSection();
    api["connectors"][0]["auth_profile"] = "key-does-not-exist";

    std::string error;
    EXPECT_FALSE(checkApiReferences(api, error));
}

TEST(ApiRefs, AcceptsTwoEndpointVersionsCoexisting)
{
    json api = apiSection();
    api["endpoints"].push_back({{"oid", "ep-v11"},
                                {"name", "Addresses v11.0"},
                                {"path", "/restapi/v11.0/Objects/Addresses"}});
    api["connectors"].push_back({{"oid", "conn-2"},
                                 {"name", "edge-fw addresses"},
                                 {"object", "dev-2"},
                                 {"auth_profile", "key-1"},
                                 {"items", json::array({{{"endpoint", "ep-v11"}}})}});

    std::string error;
    EXPECT_TRUE(checkApiReferences(api, error)) << error;
}

TEST(ApiRefs, AcceptsRePointingAConnectorToTheNewVersion)
{
    json api = apiSection();
    api["endpoints"].push_back({{"oid", "ep-v11"},
                                {"name", "Addresses v11.0"},
                                {"path", "/restapi/v11.0/Objects/Addresses"}});
    api["connectors"][0]["items"][0]["endpoint"] = "ep-v11";

    std::string error;
    EXPECT_TRUE(checkApiReferences(api, error)) << error;
}

TEST(ApiRefs, RejectsRetiringTheOldVersionWhileAConnectorStillUsesIt)
{
    json api = apiSection();
    api["endpoints"] = json::array({{{"oid", "ep-v11"},
                                     {"name", "Addresses v11.0"},
                                     {"path", "/restapi/v11.0/Objects/Addresses"}}});
    api["connectors"].push_back({{"oid", "conn-2"},
                                 {"name", "edge-fw addresses"},
                                 {"object", "dev-2"},
                                 {"auth_profile", "key-1"},
                                 {"items", json::array({{{"endpoint", "ep-v11"}}})}});

    std::string error;
    ASSERT_FALSE(checkApiReferences(api, error));
    EXPECT_NE(std::string::npos, error.find("core-fw addresses"))
        << "the connector still on the old endpoint should be the one named: " << error;
}

TEST(ApiRefs, AcceptsAConnectorCollectingSeveralEndpoints)
{
    json api = apiSection();
    api["endpoints"].push_back({{"oid", "ep-sysinfo"}, {"name", "System info"}, {"path", "/api/"}});
    api["connectors"][0]["items"] = json::array({
        {{"endpoint", "ep-v10"}, {"poll_interval_sec", 300}},
        {{"endpoint", "ep-sysinfo"}, {"poll_interval_sec", 60}},
    });

    std::string error;
    EXPECT_TRUE(checkApiReferences(api, error)) << error;
}

TEST(ApiRefs, RejectsWhenOnlyOneOfSeveralItemsDangles)
{
    json api = apiSection();
    api["endpoints"].push_back({{"oid", "ep-sysinfo"}, {"name", "System info"}, {"path", "/api/"}});
    api["connectors"][0]["items"] = json::array({
        {{"endpoint", "ep-v10"}},
        {{"endpoint", "ep-gone"}},
        {{"endpoint", "ep-sysinfo"}},
    });

    std::string error;
    EXPECT_FALSE(checkApiReferences(api, error));
    EXPECT_NE(std::string::npos, error.find("core-fw addresses")) << error;
}

TEST(ApiRefs, AcceptsAConnectorThatCollectsNothingYet)
{
    json api = apiSection();
    api["connectors"][0]["items"] = json::array();

    std::string error;
    EXPECT_TRUE(checkApiReferences(api, error)) << error;
}

TEST(ApiRefs, DisabledItemsAreStillCheckedForDanglingReferences)
{
    json api = apiSection();
    api["connectors"][0]["items"] = json::array({{{"endpoint", "ep-gone"}, {"enabled", false}}});

    std::string error;
    EXPECT_FALSE(checkApiReferences(api, error));
}

TEST(ApiRefs, IgnoresAConnectorWithNoReferencesSet)
{
    json api = apiSection();
    api["connectors"] = json::array({{{"oid", "conn-blank"}, {"name", "draft"}}});

    std::string error;
    EXPECT_TRUE(checkApiReferences(api, error)) << error;
}

TEST(ApiRefs, SkipsNonObjectEntries)
{
    json api = apiSection();
    api["connectors"].push_back("garbage");
    api["connectors"].push_back(42);

    std::string error;
    EXPECT_TRUE(checkApiReferences(api, error)) << error;
}

TEST(ApiRefs, DoesNotMatchOnNameOrPathInsteadOfOid)
{
    json api = apiSection();
    api["connectors"][0]["items"][0]["endpoint"] = "Addresses v10.2";

    std::string error;
    EXPECT_FALSE(checkApiReferences(api, error));
}

TEST(ApiRefs, TreatsAMissingArrayAsEmptyRatherThanAsAWildcard)
{
    json api = apiSection();
    api.erase("endpoints");

    std::string error;
    EXPECT_FALSE(checkApiReferences(api, error));
}
