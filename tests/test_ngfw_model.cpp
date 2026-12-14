#include "service/topology/NgfwModel.h"

#include <gtest/gtest.h>

using namespace pz::topologyd::ngfw;
using json = nlohmann::json;

TEST(Peer, ServiceConnectionCarriesLocationRegionAndTenant)
{
    const Peer p = classifyPeer("sherpain-hq.south-korea.sc.osy5synss5.gpcloudservice.com");
    EXPECT_EQ(p.kind, PeerKind::ServiceConnection);
    EXPECT_EQ(p.label, "sherpain-hq");
    EXPECT_EQ(p.region, "south-korea");
    EXPECT_EQ(p.tenant, "osy5synss5");
}

TEST(Peer, RemoteNetworkFoldsRegionIntoItsLabel)
{
    const Peer p = classifyPeer("south-korea-aspen.rn.nnjy2ycyn.gpcloudservice.com");
    EXPECT_EQ(p.kind, PeerKind::RemoteNetwork);
    EXPECT_EQ(p.label, "south-korea-aspen");
    EXPECT_EQ(p.region, "");
    EXPECT_EQ(p.tenant, "nnjy2ycyn");
}

TEST(Peer, TenantTokenIsWhatSeparatesTwoPrismaTenants)
{
    const Peer a = classifyPeer("south-korea-aspen.rn.nnjy2ycyn.gpcloudservice.com");
    const Peer b = classifyPeer("south-korea-iberis.rn.s2yyn552n.gpcloudservice.com");
    EXPECT_EQ(a.kind, b.kind);
    EXPECT_NE(a.tenant, b.tenant);
}

TEST(Peer, MultiLabelLocationBeforeTheMarkerIsKept)
{
    const Peer p = classifyPeer("sc1.south-korea.sc.os2noocyjs.gpcloudservice.com");
    EXPECT_EQ(p.kind, PeerKind::ServiceConnection);
    EXPECT_EQ(p.label, "sc1");
    EXPECT_EQ(p.tenant, "os2noocyjs");
}

TEST(Peer, BareAddressIsAnExternalPeerNotAFabricEndpoint)
{
    for (const char* ip : {"128.77.92.93", "13.124.66.36", "3.35.244.78", "8.213.133.94"})
    {
        const Peer p = classifyPeer(ip);
        EXPECT_EQ(p.kind, PeerKind::External) << ip;
        EXPECT_EQ(p.tenant, "") << ip;
    }
}

TEST(Peer, HalfFinishedHostnameIsExternalRatherThanGuessedIntoTheFabric)
{
    const Peer p = classifyPeer("sc-fqdn-eval");
    EXPECT_EQ(p.kind, PeerKind::External);
    EXPECT_EQ(p.tenant, "");
}

TEST(Peer, EmptyPeerIsUnknownNotExternal)
{
    const Peer p = classifyPeer("");
    EXPECT_EQ(p.kind, PeerKind::Unknown);
}

TEST(Peer, PortAndPrefixAreStrippedBeforeMatching)
{
    EXPECT_EQ(classifyPeer("1.214.192.59:12929").kind, PeerKind::External);
    EXPECT_EQ(classifyPeer("1.214.192.59/28").kind, PeerKind::External);
    EXPECT_EQ(classifyPeer("1.214.192.59/28").label, "1.214.192.59");
}

TEST(Address, PrivateRangesCoverRfc1918CgnatAndLinkLocal)
{
    EXPECT_TRUE(isPrivateV4("192.168.1.1/23"));
    EXPECT_TRUE(isPrivateV4("172.16.118.1/24"));
    EXPECT_TRUE(isPrivateV4("10.0.0.1"));
    EXPECT_TRUE(isPrivateV4("100.64.0.1"));
    EXPECT_TRUE(isPrivateV4("169.254.1.1"));
    EXPECT_TRUE(isPrivateV4("127.0.0.1"));
}

TEST(Address, PublicAddressesFromTheLiveBoxAreNotPrivate)
{
    EXPECT_FALSE(isPrivateV4("1.214.192.59/28"));
    EXPECT_FALSE(isPrivateV4("1.220.4.222/29"));
    EXPECT_FALSE(isPrivateV4("172.15.0.1"));
    EXPECT_FALSE(isPrivateV4("172.32.0.1"));
}

TEST(Address, NonAddressesAreNotClaimedAsPrivate)
{
    EXPECT_FALSE(isPrivateV4(""));
    EXPECT_FALSE(isPrivateV4("south-korea-aspen.rn.x.gpcloudservice.com"));
    EXPECT_FALSE(isPrivateV4("999.1.1.1"));
}

TEST(Entries, SingleEntryObjectIsNormalisedToAList)
{
    const json doc = json::parse(R"({"result":{"entry":{"@name":"only"}}})");
    const json e = entriesOf(doc);
    ASSERT_TRUE(e.is_array());
    ASSERT_EQ(e.size(), 1u);
    EXPECT_EQ(str(e[0], "@name"), "only");
}

TEST(Entries, AnEmptyPanOsResultYieldsNoEntriesRatherThanThrowing)
{
    const json doc = json::parse(R"({"@status":"success","@code":"7","result":{"@count":"0"}})");
    EXPECT_EQ(entriesOf(doc).size(), 0u);
}

TEST(Interfaces, AddressesComeFromTheEntryNameUnderTheModeNode)
{
    const json e = json::parse(R"({
      "@name":"ethernet1/1",
      "layer3":{"ip":{"entry":[{"@name":"192.168.1.1/23"},{"@name":"192.168.199.1/24"}]}}
    })");
    const auto addrs = interfaceAddresses(e);
    ASSERT_EQ(addrs.size(), 2u);
    EXPECT_EQ(addrs[0], "192.168.1.1/23");
    EXPECT_EQ(addrs[1], "192.168.199.1/24");
    EXPECT_EQ(interfaceMode(e), "layer3");
}

TEST(Interfaces, AdminStateReadsLinkStateThenDisabled)
{
    EXPECT_EQ(adminState(json::parse(R"({"link-state":"down"})")), "down");
    EXPECT_EQ(adminState(json::parse(R"({"link-state":"up"})")), "up");
    EXPECT_EQ(adminState(json::parse(R"({"disabled":"yes"})")), "down");
    EXPECT_EQ(adminState(json::parse(R"({"@name":"ethernet1/1"})")), "up");
}

TEST(Ike, GatewayCarriesItsInterfaceAndClassifiedPeer)
{
    const json doc = json::parse(R"({"result":{"entry":[
      {"@name":"SC-sherpain","local-address":{"ip":"1.214.192.59/28","interface":"ethernet1/2"},
       "peer-address":{"fqdn":"sc-sherpain.south-korea.sc.gyoyy52oy.gpcloudservice.com"},
       "protocol":{"version":"ikev2"}},
      {"@name":"arbor","local-address":{"ip":"1.214.192.59/28","interface":"ethernet1/2"},
       "peer-address":{"ip":"13.124.66.36"}}
    ]}})");

    const auto gws = readIkeGateways(doc);
    ASSERT_EQ(gws.size(), 2u);

    EXPECT_EQ(gws[0].interfaceName, "ethernet1/2");
    EXPECT_EQ(gws[0].localIp, "1.214.192.59/28");
    EXPECT_EQ(gws[0].peer.kind, PeerKind::ServiceConnection);
    EXPECT_EQ(gws[0].peer.tenant, "gyoyy52oy");
    EXPECT_EQ(gws[0].version, "ikev2");

    EXPECT_EQ(gws[1].peer.kind, PeerKind::External);
    EXPECT_EQ(gws[1].peer.addr, "13.124.66.36");
}

TEST(GlobalProtect, PortalReportsItsInterfaceAndTheUnionOfAdvertisedGateways)
{
    const json doc = json::parse(R"({"result":{"entry":[{
      "@name":"Sherpain-PO",
      "portal-config":{"local-address":{"ip":{"ipv4":"192.168.1.1/23"},"interface":"ethernet1/1"}},
      "client-config":{"configs":{"entry":[
        {"@name":"a","gateways":{"external":{"list":{"entry":[
           {"@name":"ext","ip":{"ipv4":"1.214.192.59:12929"}}]}}}},
        {"@name":"b","gateways":{"external":{"list":{"entry":[
           {"@name":"ext","ip":{"ipv4":"1.214.192.59:12929"}},
           {"@name":"jp-gw","ip":{"ipv4":"18.176.31.154"}}]}}}}
      ]}}
    }]}})");

    const auto portals = readGpPortals(doc);
    ASSERT_EQ(portals.size(), 1u);
    EXPECT_EQ(portals[0].interfaceName, "ethernet1/1");
    EXPECT_EQ(portals[0].localIp, "192.168.1.1/23");
    ASSERT_EQ(portals[0].gateways.size(), 2u);
    EXPECT_EQ(portals[0].gateways[0], "ext @ 1.214.192.59:12929");
    EXPECT_EQ(portals[0].gateways[1], "jp-gw @ 18.176.31.154");
}

TEST(GlobalProtect, GatewayCollectsEveryClientPoolAcrossItsConfigs)
{
    const json doc = json::parse(R"({"result":{"entry":[{
      "@name":"Sherpain_GW","tunnel-mode":"yes",
      "remote-user-tunnel-configs":{"entry":[
        {"@name":"yhlee","ip-pool":{"member":["172.16.110.0/29"]}},
        {"@name":"pre","ip-pool":{"member":["172.16.26.0/29","172.16.28.0/25"]}}
      ]}
    }]}})");

    const auto gws = readGpGateways(doc);
    ASSERT_EQ(gws.size(), 1u);
    EXPECT_TRUE(gws[0].tunnelMode);
    ASSERT_EQ(gws[0].pools.size(), 3u);
    EXPECT_EQ(gws[0].pools[0], "172.16.110.0/29");
    EXPECT_EQ(gws[0].pools[2], "172.16.28.0/25");
}

TEST(GlobalProtect, GatewayWithoutALocalAddressLeavesItBlankRatherThanInventingOne)
{
    const json doc = json::parse(R"({"result":{"entry":[{"@name":"Sherpain_GW","tunnel-mode":"yes"}]}})");
    const auto gws = readGpGateways(doc);
    ASSERT_EQ(gws.size(), 1u);
    EXPECT_EQ(gws[0].interfaceName, "");
    EXPECT_EQ(gws[0].localIp, "");
}

TEST(InterfaceRole, NamesAreStableAndDistinct)
{
    EXPECT_STREQ(ifRoleName(IfRole::Wan), "wan");
    EXPECT_STREQ(ifRoleName(IfRole::Edge), "edge");
    EXPECT_STREQ(ifRoleName(IfRole::Lan), "lan");
    EXPECT_STREQ(ifRoleName(IfRole::Loopback), "loopback");
    EXPECT_STREQ(ifRoleName(IfRole::Tunnel), "tunnel");
    EXPECT_STREQ(ifRoleName(IfRole::Unknown), "unknown");
}

TEST(PeerKindNames, AreStableAndDistinct)
{
    EXPECT_STREQ(peerKindName(PeerKind::ServiceConnection), "service_connection");
    EXPECT_STREQ(peerKindName(PeerKind::RemoteNetwork), "remote_network");
    EXPECT_STREQ(peerKindName(PeerKind::External), "external");
    EXPECT_STREQ(peerKindName(PeerKind::Unknown), "unknown");

    EXPECT_STRNE(peerKindName(PeerKind::ServiceConnection), peerKindName(PeerKind::RemoteNetwork));
}

TEST(Str, ReturnsAStringFieldVerbatim)
{
    EXPECT_EQ(str(json::parse(R"({"@name":"ethernet1/1"})"), "@name"), "ethernet1/1");
    EXPECT_EQ(str(json::parse(R"({"@name":""})"), "@name"), "");
}

TEST(Str, RendersANonStringFieldRatherThanDroppingIt)
{
    EXPECT_EQ(str(json::parse(R"({"mtu":1500})"), "mtu"), "1500");
    EXPECT_EQ(str(json::parse(R"({"enabled":true})"), "enabled"), "true");
    EXPECT_EQ(str(json::parse(R"({"member":["a","b"]})"), "member"), R"(["a","b"])");
}

TEST(Str, AbsentNullOrNonObjectYieldsEmpty)
{
    EXPECT_EQ(str(json::parse(R"({"a":1})"), "b"), "");
    EXPECT_EQ(str(json::parse(R"({"a":null})"), "a"), "");
    EXPECT_EQ(str(json::array({1, 2}), "a"), "");
    EXPECT_EQ(str(json("a string"), "a"), "");
    EXPECT_EQ(str(json(nullptr), "a"), "");
}

TEST(Entries, AListComesBackUnchanged)
{
    const auto e = entriesOf(json::parse(R"({"result":{"entry":[{"@name":"a"},{"@name":"b"}]}})"));
    ASSERT_EQ(e.size(), 2u);
    EXPECT_EQ(str(e[0], "@name"), "a");
    EXPECT_EQ(str(e[1], "@name"), "b");
}

TEST(Entries, WorksWithOrWithoutTheResultWrapper)
{
    const auto wrapped = entriesOf(json::parse(R"({"result":{"entry":[{"@name":"a"}]}})"));
    const auto bare = entriesOf(json::parse(R"({"entry":[{"@name":"a"}]})"));
    ASSERT_EQ(wrapped.size(), 1u);
    ASSERT_EQ(bare.size(), 1u);
    EXPECT_EQ(str(wrapped[0], "@name"), str(bare[0], "@name"));
}

TEST(Entries, AnythingThatIsNotAListOrObjectYieldsNoEntries)
{
    EXPECT_TRUE(entriesOf(json::parse(R"({"result":{"entry":"a string"}})")).empty());
    EXPECT_TRUE(entriesOf(json::parse(R"({"result":{"entry":42}})")).empty());
    EXPECT_TRUE(entriesOf(json::parse(R"({"result":{}})")).empty());
    EXPECT_TRUE(entriesOf(json::array({1, 2})).empty());
    EXPECT_TRUE(entriesOf(json("a string")).empty());
    EXPECT_TRUE(entriesOf(json(nullptr)).empty());
}

TEST(Entries, ANonObjectResultIsNotTreatedAsTheWrapper)
{
    const auto e = entriesOf(json::parse(R"({"result":"none","entry":[{"@name":"a"}]})"));
    ASSERT_EQ(e.size(), 1u);
    EXPECT_EQ(str(e[0], "@name"), "a");
}

TEST(Interfaces, ModeIsWhicheverNodeThePanOsDocumentCarries)
{
    for (const char* mode : {"layer3", "layer2", "tap", "ha", "virtual-wire", "aggregate-group"})
    {
        json e = json::object();
        e[mode] = json::object();
        EXPECT_EQ(interfaceMode(e), mode) << mode;
    }

    EXPECT_EQ(interfaceMode(json::parse(R"({"@name":"ethernet1/1"})")), "") << "no mode node at all";
}

TEST(Interfaces, ModeIsReportedInAFixedOrderWhenSeveralNodesArePresent)
{
    const json e = json::parse(R"({"layer2":{},"layer3":{}})");
    EXPECT_EQ(interfaceMode(e), "layer3");
}

TEST(Interfaces, AggregateGroupIsAModeButCarriesNoAddressesOfItsOwn)
{
    const json e = json::parse(R"({"@name":"ethernet1/3","aggregate-group":"ae1"})");
    EXPECT_EQ(interfaceMode(e), "aggregate-group");
    EXPECT_TRUE(interfaceAddresses(e).empty());
}

TEST(Interfaces, AddressesAreReadFromTheFirstModeThatHasAny)
{
    const json e = json::parse(R"({"@name":"ethernet1/4",
      "layer3":{"ip":{"entry":[{"@name":"10.1.1.1/24"}]}}})");

    const auto addrs = interfaceAddresses(e);
    ASSERT_EQ(addrs.size(), 1u);
    EXPECT_EQ(addrs[0], "10.1.1.1/24");
}

TEST(Interfaces, ASingleAddressObjectIsNormalisedLikeAList)
{
    const json e = json::parse(R"({"layer3":{"ip":{"entry":{"@name":"10.2.2.2/30"}}}})");
    const auto addrs = interfaceAddresses(e);
    ASSERT_EQ(addrs.size(), 1u);
    EXPECT_EQ(addrs[0], "10.2.2.2/30");
}

TEST(Interfaces, AnEntryWithoutANameContributesNoAddress)
{
    const json e = json::parse(R"({"layer3":{"ip":{"entry":[{"@name":""},{"comment":"x"}]}}})");
    EXPECT_TRUE(interfaceAddresses(e).empty());
}

TEST(Interfaces, AModeWithNoIpNodeYieldsNoAddresses)
{
    EXPECT_TRUE(interfaceAddresses(json::parse(R"({"layer3":{}})")).empty());
    EXPECT_TRUE(interfaceAddresses(json::parse(R"({"layer3":"enabled"})")).empty()) << "mode is not an object";
    EXPECT_TRUE(interfaceAddresses(json::parse(R"({"@name":"loopback.1"})")).empty()) << "no mode node";
}

TEST(Interfaces, AdminStateReadsLinkStateCaseInsensitivelyAndAheadOfDisabled)
{
    EXPECT_EQ(adminState(json::parse(R"({"link-state":"DOWN"})")), "down");
    EXPECT_EQ(adminState(json::parse(R"({"link-state":"Up"})")), "up");

    EXPECT_EQ(adminState(json::parse(R"({"link-state":"up","disabled":"yes"})")), "up");
    EXPECT_EQ(adminState(json::parse(R"({"link-state":"down","disabled":"no"})")), "down");
}

TEST(Interfaces, AdminStateTreatsOnlyAnExplicitDisabledFlagAsDown)
{
    EXPECT_EQ(adminState(json::parse(R"({"disabled":"yes"})")), "down");
    EXPECT_EQ(adminState(json::parse(R"({"disabled":"true"})")), "down");
    EXPECT_EQ(adminState(json::parse(R"({"disabled":"no"})")), "up");
    EXPECT_EQ(adminState(json::parse(R"({"disabled":""})")), "up");

    EXPECT_EQ(adminState(json::parse(R"({"link-state":"auto"})")), "up");
    EXPECT_EQ(adminState(json::object()), "up");
}

TEST(Ike, PeerAddressPrefersTheIpFieldOverTheFqdn)
{
    const json doc = json::parse(R"({"result":{"entry":[{"@name":"g",
      "peer-address":{"ip":"203.0.113.7","fqdn":"hq.south-korea.sc.abc123.gpcloudservice.com"}}]}})");

    const auto gws = readIkeGateways(doc);
    ASSERT_EQ(gws.size(), 1u);
    EXPECT_EQ(gws[0].peer.addr, "203.0.113.7");
    EXPECT_EQ(gws[0].peer.kind, PeerKind::External);
}

TEST(Ike, AGatewayWithNoPeerAddressIsUnknownRatherThanDropped)
{
    const json doc = json::parse(R"({"result":{"entry":[{"@name":"half-built",
      "local-address":{"interface":"ethernet1/2"}}]}})");

    const auto gws = readIkeGateways(doc);
    ASSERT_EQ(gws.size(), 1u);
    EXPECT_EQ(gws[0].name, "half-built");
    EXPECT_EQ(gws[0].peer.kind, PeerKind::Unknown);
    EXPECT_EQ(gws[0].interfaceName, "ethernet1/2");
    EXPECT_EQ(gws[0].localIp, "") << "no ip node means no address, not a guessed one";
}

TEST(Ike, NonObjectEntriesAreSkippedWithoutLosingTheRest)
{
    const json doc = json::parse(R"({"result":{"entry":[
      "garbage", {"@name":"real","peer-address":{"ip":"198.51.100.1"}}, 42]}})");

    const auto gws = readIkeGateways(doc);
    ASSERT_EQ(gws.size(), 1u);
    EXPECT_EQ(gws[0].name, "real");
}

TEST(Ike, VersionIsBlankWhenTheProtocolNodeIsAbsent)
{
    const json doc = json::parse(R"({"result":{"entry":[{"@name":"g","peer-address":{"ip":"198.51.100.1"}}]}})");
    EXPECT_EQ(readIkeGateways(doc)[0].version, "");
}

TEST(GlobalProtect, PortalUnionCoversInternalGatewaysAsWellAsExternal)
{
    const json doc = json::parse(R"({"result":{"entry":[{
      "@name":"P",
      "client-config":{"configs":{"entry":[
        {"@name":"a","gateways":{
           "external":{"list":{"entry":[{"@name":"ext","ip":{"ipv4":"203.0.113.1"}}]}},
           "internal":{"list":{"entry":[{"@name":"int","ip":{"ipv4":"10.0.0.1"}}]}}}}
      ]}}
    }]}})");

    const auto portals = readGpPortals(doc);
    ASSERT_EQ(portals.size(), 1u);
    ASSERT_EQ(portals[0].gateways.size(), 2u);
    EXPECT_EQ(portals[0].gateways[0], "ext @ 203.0.113.1");
    EXPECT_EQ(portals[0].gateways[1], "int @ 10.0.0.1");
}

TEST(GlobalProtect, PortalGatewayFallsBackToItsFqdnAndThenToItsNameAlone)
{
    const json doc = json::parse(R"({"result":{"entry":[{
      "@name":"P",
      "client-config":{"configs":{"entry":[
        {"@name":"a","gateways":{"external":{"list":{"entry":[
           {"@name":"by-fqdn","fqdn":"gw.example.com"},
           {"@name":"nameless-address-less"}]}}}}
      ]}}
    }]}})");

    const auto portals = readGpPortals(doc);
    ASSERT_EQ(portals.size(), 1u);
    ASSERT_EQ(portals[0].gateways.size(), 2u);
    EXPECT_EQ(portals[0].gateways[0], "by-fqdn @ gw.example.com");
    EXPECT_EQ(portals[0].gateways[1], "nameless-address-less") << "a named gateway with no address still counts";
}

TEST(GlobalProtect, PortalWithNoClientConfigStillAppearsWithAnEmptyGatewayList)
{
    const json doc = json::parse(R"({"result":{"entry":[{"@name":"P",
      "portal-config":{"local-address":{"ip":{"ipv4":"192.168.1.1/23"},"interface":"ethernet1/1"}}}]}})");

    const auto portals = readGpPortals(doc);
    ASSERT_EQ(portals.size(), 1u);
    EXPECT_EQ(portals[0].name, "P");
    EXPECT_EQ(portals[0].interfaceName, "ethernet1/1");
    EXPECT_TRUE(portals[0].gateways.empty());
}

TEST(GlobalProtect, GatewayTunnelModeIsOnlyTrueForAnAffirmativeValue)
{
    auto tunnelMode = [](const char* value)
    {
        const json doc = json::parse(std::string(R"({"result":{"entry":[{"@name":"g","tunnel-mode":")") + value +
                                     R"("}]}})");
        return readGpGateways(doc)[0].tunnelMode;
    };

    EXPECT_TRUE(tunnelMode("yes"));
    EXPECT_TRUE(tunnelMode("true"));
    EXPECT_FALSE(tunnelMode("no"));
    EXPECT_FALSE(tunnelMode(""));
    EXPECT_FALSE(tunnelMode("Yes")) << "PAN-OS writes these lower-case; anything else is not an affirmation";

    const json doc = json::parse(R"({"result":{"entry":[{"@name":"g"}]}})");
    EXPECT_FALSE(readGpGateways(doc)[0].tunnelMode) << "absent means not tunnelled";
}

TEST(GlobalProtect, GatewayAcceptsASinglePoolWrittenAsAStringRatherThanAList)
{
    const json doc = json::parse(R"({"result":{"entry":[{"@name":"g",
      "remote-user-tunnel-configs":{"entry":[{"@name":"c","ip-pool":{"member":"172.16.1.0/24"}}]}}]}})");

    const auto gws = readGpGateways(doc);
    ASSERT_EQ(gws.size(), 1u);
    ASSERT_EQ(gws[0].pools.size(), 1u);
    EXPECT_EQ(gws[0].pools[0], "172.16.1.0/24");
}

TEST(GlobalProtect, GatewayConfigWithoutAPoolContributesNothingAndBreaksNothing)
{
    const json doc = json::parse(R"({"result":{"entry":[{"@name":"g",
      "remote-user-tunnel-configs":{"entry":[
        {"@name":"no-pool"},
        {"@name":"empty-pool","ip-pool":{}},
        {"@name":"real","ip-pool":{"member":["172.16.2.0/24"]}}]}}]}})");

    const auto gws = readGpGateways(doc);
    ASSERT_EQ(gws.size(), 1u);
    ASSERT_EQ(gws[0].pools.size(), 1u);
    EXPECT_EQ(gws[0].pools[0], "172.16.2.0/24");
}

TEST(GlobalProtect, ReadersReturnNothingForAnEmptyDocumentRatherThanThrowing)
{
    for (const char* body : {R"({"result":{}})", R"({"result":{"entry":[]}})", R"({})", "null"})
    {
        const json doc = json::parse(body);
        EXPECT_TRUE(readGpPortals(doc).empty()) << body;
        EXPECT_TRUE(readGpGateways(doc).empty()) << body;
        EXPECT_TRUE(readIkeGateways(doc).empty()) << body;
    }
}

namespace
{

std::string xmlAnswer(const std::string& inner)
{
    return "<response status=\"success\"><result>" + inner + "</result></response>";
}

json xmlEndpoint(const std::string& xpath)
{
    return {{"path", "/api/"},
            {"params", {{{"name", "type"}, {"value", "config"}},
                        {{"name", "action"}, {"value", "show"}},
                        {{"name", "xpath"}, {"value", xpath}}}}};
}

const std::string kDevice = "/config/devices/entry[@name='localhost.localdomain']";

}

TEST(ConfigXml, EthernetInterfacesMatchTheRestDocument)
{
    const json rest = json::parse(R"({"result":{"entry":[
      {"@name":"ethernet1/1","layer3":{"ip":{"entry":[{"@name":"192.168.1.1/23"},{"@name":"192.168.199.1/24"}]},
                                       "lldp":{"enable":"no"}},"link-state":"auto","comment":"A & B"},
      {"@name":"ethernet1/2","layer3":{"ip":{"entry":[{"@name":"1.214.192.59/28"}]}}}
    ]}})");
    const json xml = fromConfigXml(xmlAnswer(R"(
      <ethernet>
        <entry name="ethernet1/1">
          <layer3><ip><entry name="192.168.1.1/23"/><entry name="192.168.199.1/24"/></ip>
                  <lldp><enable>no</enable></lldp></layer3>
          <link-state>auto</link-state><comment>A &amp; B</comment>
        </entry>
        <entry name="ethernet1/2"><layer3><ip><entry name="1.214.192.59/28"/></ip></layer3></entry>
      </ethernet>)"));
    EXPECT_EQ(xml, rest);
    EXPECT_EQ(interfaceAddresses(entriesOf(xml)[0]), interfaceAddresses(entriesOf(rest)[0]));
}

TEST(ConfigXml, TunnelAndIkeGatewayMatchTheRestDocument)
{
    EXPECT_EQ(fromConfigXml(xmlAnswer(R"(<ipsec><entry name="to-sc"><auto-key>
                <ike-gateway><entry name="SC-sherpain"/></ike-gateway>
                <ipsec-crypto-profile>default</ipsec-crypto-profile></auto-key>
                <tunnel-interface>tunnel.1</tunnel-interface><disabled>no</disabled></entry></ipsec>)")),
              json::parse(R"({"result":{"entry":[{"@name":"to-sc","auto-key":{
                "ike-gateway":{"entry":[{"@name":"SC-sherpain"}]},"ipsec-crypto-profile":"default"},
                "tunnel-interface":"tunnel.1","disabled":"no"}]}})"));

    const auto gws = readIkeGateways(fromConfigXml(xmlAnswer(R"(<gateway><entry name="SC-sherpain">
        <local-address><ip>1.214.192.59/28</ip><interface>ethernet1/2</interface></local-address>
        <peer-address><fqdn>sc-sherpain.south-korea.sc.gyoyy52oy.gpcloudservice.com</fqdn></peer-address>
        <protocol><version>ikev2</version></protocol></entry></gateway>)")));
    ASSERT_EQ(gws.size(), 1u);
    EXPECT_EQ(gws[0].interfaceName, "ethernet1/2");
    EXPECT_EQ(gws[0].peer.tenant, "gyoyy52oy");
    EXPECT_EQ(gws[0].version, "ikev2");
}

TEST(ConfigXml, GlobalProtectIsReadAcrossEveryVsys)
{
    const auto portals = readGpPortals(fromConfigXml(xmlAnswer(R"(
      <global-protect-portal><entry name="P1">
        <portal-config><local-address><ip><ipv4>192.168.1.1/23</ipv4></ip><interface>ethernet1/1</interface></local-address></portal-config>
        <client-config><configs><entry name="a"><gateways><external><list>
          <entry name="ext"><ip><ipv4>1.214.192.59:12929</ipv4></ip></entry></list></external></gateways></entry></configs></client-config>
      </entry></global-protect-portal>
      <global-protect-portal><entry name="P2"><portal-config/></entry></global-protect-portal>)")));
    ASSERT_EQ(portals.size(), 2u);
    EXPECT_EQ(portals[0].interfaceName, "ethernet1/1");
    EXPECT_EQ(portals[0].localIp, "192.168.1.1/23");
    ASSERT_EQ(portals[0].gateways.size(), 1u);
    EXPECT_EQ(portals[0].gateways[0], "ext @ 1.214.192.59:12929");
    EXPECT_EQ(portals[1].name, "P2");
    EXPECT_EQ(portals[1].interfaceName, "");

    const auto gws = readGpGateways(fromConfigXml(xmlAnswer(R"(<global-protect-gateway><entry name="GW">
        <tunnel-mode>yes</tunnel-mode><remote-user-tunnel-configs><entry name="x">
        <ip-pool><member>172.16.110.0/29</member></ip-pool></entry></remote-user-tunnel-configs></entry></global-protect-gateway>)")));
    ASSERT_EQ(gws.size(), 1u);
    EXPECT_TRUE(gws[0].tunnelMode);
    ASSERT_EQ(gws[0].pools.size(), 1u);
}

TEST(ConfigXml, CandidateAttributesAndAnEntryLevelXpathReadTheSame)
{
    EXPECT_EQ(fromConfigXml(R"(<response status="success" code="19"><result total-count="1" count="1">
                <entry name="e1" admin="kim" dirtyId="3"><comment admin="kim" dirtyId="3">x</comment></entry></result></response>)"),
              json::parse(R"({"result":{"entry":[{"@name":"e1","comment":"x"}]}})"));
}

TEST(ConfigXml, ARefusedCutOrForeignAnswerIsEmptyRatherThanAnError)
{
    EXPECT_TRUE(fromConfigXml(R"(<response status="error"><msg><line>No such node</line></msg></response>)").empty());
    EXPECT_TRUE(fromConfigXml(R"(<response status="success"><result><ethernet><entry na)").empty());
    EXPECT_TRUE(fromConfigXml("<html><body>login</body></html>").empty());
    EXPECT_EQ(entriesOf(fromConfigXml(R"(<response status="success" code="7"><result/></response>)")).size(), 0u);
}

TEST(ConfigXml, TheXpathNamesTheSameResourceRestDoes)
{
    EXPECT_EQ(resourcePath(xmlEndpoint(kDevice + "/network/interface/ethernet")), "/Network/EthernetInterfaces");
    EXPECT_EQ(resourcePath(xmlEndpoint(kDevice + "/network/interface/ethernet/entry")), "/Network/EthernetInterfaces");
    EXPECT_EQ(resourcePath(xmlEndpoint(kDevice + "/network/tunnel/ipsec")), "/Network/IPSecTunnels");
    EXPECT_EQ(resourcePath(xmlEndpoint(kDevice + "/vsys/entry/global-protect/global-protect-portal")), "/Network/GlobalProtectPortals");
    EXPECT_EQ(resourcePath(xmlEndpoint(kDevice + "/vsys/entry/global-protect/global-protect-gateway")), "/Network/GlobalProtectGateways");

    EXPECT_EQ(resourcePath(xmlEndpoint(kDevice + "/network/tunnel/global-protect-gateway")), "");
    EXPECT_EQ(resourcePath(xmlEndpoint(kDevice + "/network/interface/ethernet/entry[@name='ethernet1/1']")), "");
    EXPECT_EQ(resourcePath(xmlEndpoint(kDevice + "/network/tunnel/ipsec/entry/@name")), "");
    EXPECT_EQ(resourcePath(json{{"path", "/api/"}, {"params", {{{"name", "cmd"}, {"value", "<show><interface>all</interface></show>"}}}}}), "");

    EXPECT_EQ(resourcePath(json{{"path", "/restapi/v10.2/Network/IPSecTunnels"}, {"params", json::array()}}),
              "/restapi/v10.2/Network/IPSecTunnels");
}
