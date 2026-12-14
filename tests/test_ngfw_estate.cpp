#include "service/topology/NgfwEstate.h"
#include "service/topology/NgfwModel.h"
#include "service/topology/NgfwOps.h"

#include <gtest/gtest.h>

#include <string>

using namespace pz::topologyd::ngfw;
using json = nlohmann::json;

namespace
{

std::string ok(const std::string& result)
{
    return "<response status=\"success\"><result>" + result + "</result></response>";
}

json op(const std::string& cmd)
{
    return {{"path", "/api/"}, {"params", {{{"name", "type"}, {"value", "op"}}, {{"name", "cmd"}, {"value", cmd}}}}};
}

json firewall(const std::string& oid, const std::string& target, const std::string& address)
{
    return {{"oid", oid},
            {"name", "fw-" + oid},
            {"target", target},
            {"interfaces", {{"list", {{{"name", "ethernet1/1"}, {"addresses", {address}}}}}}}};
}

json link(const std::string& device, const std::string& kind, const std::string& peer, const std::string& tenant = "")
{
    return {{"device", device}, {"kind", kind}, {"peer", peer}, {"label", peer}, {"tenant", tenant}};
}

json estate(json devices, json links, json tenants = json::array())
{
    return {{"sase", {{"tenants", std::move(tenants)}}},
            {"ngfw", {{"devices", std::move(devices)}, {"links", std::move(links)}}}};
}

}

TEST(Op, IsReadFromTheCommandHoweverItsEmptyElementsAreWritten)
{
    EXPECT_EQ(opOf(op("<show><system><info/></system></show>")), Op::System);
    EXPECT_EQ(opOf(op("<show><system><info></info></system></show>")), Op::System);
    EXPECT_EQ(opOf(op(" <show> <system> <resources /> </system> </show> ")), Op::Resources);
    EXPECT_EQ(opOf(op("<show><interface>all</interface></show>")), Op::Interfaces);
    EXPECT_EQ(opOf(op("<show><vpn><flow/></vpn></show>")), Op::VpnFlow);
}

TEST(Op, IgnoresOtherCommandsAndConfigurationReads)
{
    EXPECT_EQ(opOf(op("<show><interface>ethernet1/1</interface></show>")), Op::None);
    EXPECT_EQ(opOf(op("<request><restart><system/></restart></request>")), Op::None);
    EXPECT_EQ(opOf({{"path", "/restapi/v10.2/Network/Zones"}}), Op::None);
    EXPECT_EQ(opOf({{"path", "/api/"}, {"params", {{{"name", "xpath"}, {"value", "/config"}}}}}), Op::None);
}

TEST(ReadOp, NothingIsReadFromARefusedCutOrForeignBody)
{
    EXPECT_TRUE(readOp(Op::System, "<response status=\"error\"><msg>no</msg></response>").empty());
    EXPECT_TRUE(readOp(Op::System, "<response status=\"success\"><result><system>").empty());
    EXPECT_TRUE(readOp(Op::System, "{\"result\":{}}").empty());
    EXPECT_TRUE(readOp(Op::System, "").empty());
}

TEST(ReadOp, SystemLeavesOutWhatTheDeviceDoesNotKnow)
{
    const json s = readOp(Op::System, ok("<system><hostname>FW</hostname><model>PA-440</model><serial>unknown</serial>"
                                         "<sw-version>11.1.13</sw-version><ip-address>192.168.1.189</ip-address></system>"));
    EXPECT_EQ(s["model"], "PA-440");
    EXPECT_EQ(s["version"], "11.1.13");
    EXPECT_EQ(s["mgmt_ip"], "192.168.1.189");
    EXPECT_FALSE(s.contains("serial"));
}

TEST(ReadOp, GpAppVersionIsLeftOutUntilOneIsActivated)
{
    const auto app = [](const std::string& version) {
        return readOp(Op::System, ok("<system><hostname>FW</hostname><global-protect-client-package-version>" + version +
                                     "</global-protect-client-package-version></system>"));
    };
    EXPECT_EQ(app("6.2.8-c263")["gp_version"], "6.2.8-c263");
    EXPECT_FALSE(app("0.0.0").contains("gp_version"));
}

TEST(ReadOp, ManagementCpuIsWhatTopDoesNotCallIdle)
{
    const auto cpu = [](const std::string& line) {
        return readOp(Op::Resources, ok("<![CDATA[top - 1:00 up 45 days, load average: 1.0\n" + line + "\nMiB Mem : 1\n]]>"));
    };
    EXPECT_EQ(cpu("%Cpu(s): 12.1 us,  1.9 sy,  0.0 ni, 14.2 id,  0.0 wa,  0.0 hi")["mgmt_cpu"], 86);
    EXPECT_EQ(cpu("Cpu(s):  6.1%us,  2.0%sy,  0.0%ni, 90.2%id,  0.3%wa")["mgmt_cpu"], 10);
    EXPECT_EQ(cpu("%Cpu(s):  0.0 us,  0.0 sy,  0.0 ni,100.0 id")["mgmt_cpu"], 0);
    EXPECT_TRUE(cpu("no processor line").empty());
}

TEST(ReadOp, DataplaneAveragesEveryCoreOfEveryProcessor)
{
    const json d = readOp(Op::Dataplane, ok("<resource-monitor><data-processors>"
        "<dp0><minute><cpu-load-average><entry><coreid>0</coreid><value>0</value></entry>"
        "<entry><coreid>1</coreid><value>10</value></entry></cpu-load-average>"
        "<cpu-load-maximum><entry><coreid>0</coreid><value>99</value></entry></cpu-load-maximum></minute></dp0>"
        "<dp1><minute><cpu-load-average><entry><coreid>0</coreid><value>50</value></entry></cpu-load-average></minute></dp1>"
        "</data-processors></resource-monitor>"));
    EXPECT_EQ(d["dp_cpu"], 20);
    EXPECT_EQ(d["dp_cpu_peak"], 50);
}

TEST(ReadOp, ZeroSessionsIsAFigureAndAMissingOneIsNot)
{
    const json s = readOp(Op::Session, ok("<num-active>0</num-active><num-max>199998</num-max><kbps>1200</kbps>"));
    EXPECT_EQ(s["sessions"], 0);
    EXPECT_EQ(s["sessions_max"], 199998);
    EXPECT_FALSE(s.contains("cps"));
}

TEST(ReadOp, InterfacesCarryZoneRouterAndTheLinkOfTheirPort)
{
    const json r = readOp(Op::Interfaces, ok(
        "<hw><entry><name>ethernet1/1</name><state>up</state><speed>1000</speed></entry>"
        "<entry><name>ethernet1/2</name><state>down</state><speed>ukn</speed></entry></hw>"
        "<ifnet><entry><name>ethernet1/1</name><zone>Trust</zone><fwd>vr:default</fwd><ip>192.168.1.1/23</ip></entry>"
        "<entry><name>ethernet1/2.100</name><zone>DMZ</zone><fwd>N/A</fwd><ip>N/A</ip></entry>"
        "<entry><name>tunnel.2</name><zone>VPN</zone><fwd>lr:core</fwd><ip>169.254.254.1/32</ip></entry></ifnet>"));
    ASSERT_EQ(r["list"].size(), 3u);
    EXPECT_EQ(r["list"][0], (json{{"name", "ethernet1/1"}, {"zone", "Trust"}, {"router", "default"},
                                  {"ip", "192.168.1.1/23"}, {"link", "up"}, {"speed", "1000"}}));
    EXPECT_EQ(r["list"][1], (json{{"name", "ethernet1/2.100"}, {"zone", "DMZ"}, {"link", "down"}}));
    EXPECT_EQ(r["list"][2]["router"], "core");
    EXPECT_FALSE(r["list"][2].contains("link"));
}

TEST(ReadOp, HaTellsThePairApart)
{
    EXPECT_EQ(readOp(Op::Ha, ok("<enabled>no</enabled>"))["enabled"], false);

    const json h = readOp(Op::Ha, ok("<enabled>yes</enabled><group><mode>Active-Passive</mode>"
        "<local-info><state>active</state><mgmt-ip>10.0.0.1/24</mgmt-ip></local-info>"
        "<peer-info><state>passive</state><mgmt-ip>10.0.0.2/24</mgmt-ip><conn-status>up</conn-status></peer-info>"
        "<running-sync>synchronized</running-sync></group>"));
    EXPECT_EQ(h["mode"], "Active-Passive");
    EXPECT_EQ(h["state"], "active");
    EXPECT_EQ(h["peer_state"], "passive");
    EXPECT_EQ(h["peer_ip"], "10.0.0.2/24");
    EXPECT_EQ(h["peer_link"], "up");
    EXPECT_EQ(h["sync"], "synchronized");
}

TEST(ReadOp, GlobalProtectUsersAreTheTotalOrTheSumOfTheGateways)
{
    EXPECT_EQ(readOp(Op::GpStats, ok("<Gateway><name>a</name><CurrentUsers>2</CurrentUsers></Gateway>"
                                     "<TotalCurrentUsers>7</TotalCurrentUsers>"))["gp_users"], 7);
    EXPECT_EQ(readOp(Op::GpStats, ok("<Gateway><CurrentUsers>2</CurrentUsers></Gateway>"
                                     "<Gateway><CurrentUsers>3</CurrentUsers></Gateway>"))["gp_users"], 5);
    EXPECT_FALSE(readOp(Op::GpStats, ok("<other/>")).contains("gp_users"));
}

TEST(ReadOp, VpnFlowListsIpsecTunnelsWithTheirPeer)
{
    const json f = readOp(Op::VpnFlow, ok("<IPSec><entry><name>hq</name><state>active</state><peerip>1.2.3.4</peerip>"
        "<localip>5.6.7.8</localip><outer-if>ethernet1/2</outer-if></entry>"
        "<entry><name>dr</name><state>init</state><peerip>0.0.0.0</peerip></entry></IPSec>"
        "<SSL-VPN><entry><name>gp</name></entry></SSL-VPN>"));
    ASSERT_EQ(f["list"].size(), 2u);
    EXPECT_EQ(f["list"][0]["up"], true);
    EXPECT_EQ(f["list"][0]["peer"], "1.2.3.4");
    EXPECT_EQ(f["list"][1]["up"], false);
}

TEST(ReadOp, InterfacesLeaveOutWhatCarriesNoTraffic)
{
    const json r = readOp(Op::Interfaces, ok(
        "<hw/><ifnet><entry><name>ha1-a</name><fwd>ha</fwd><ip>N/A</ip></entry><entry><name>hsci</name></entry>"
        "<entry><name>loopback</name><fwd>N/A</fwd></entry><entry><name>tunnel</name></entry>"
        "<entry><name>loopback.1</name><zone>LAN</zone><fwd>vr:default</fwd><ip>172.16.19.1/32</ip></entry></ifnet>"));
    ASSERT_EQ(r["list"].size(), 1u);
    EXPECT_EQ(r["list"][0]["name"], "loopback.1");
}

TEST(ReadOp, InterfacesKeepABareInterfaceThatWasConfigured)
{
    const json r = readOp(Op::Interfaces, ok(
        "<hw/><ifnet><entry><name>loopback</name><zone>Trust</zone><fwd>lr:Default</fwd><ip>172.16.129.1/32</ip></entry>"
        "<entry><name>tunnel</name><fwd>N/A</fwd><ip>N/A</ip></entry><entry><name>vlan</name></entry></ifnet>"));
    ASSERT_EQ(r["list"].size(), 1u);
    EXPECT_EQ(r["list"][0]["name"], "loopback");
    EXPECT_EQ(r["list"][0]["zone"], "Trust");
    EXPECT_EQ(r["list"][0]["router"], "Default");
}

TEST(ReadOp, GpGatewayStatusSaysWhichPortUsersArriveOn)
{
    EXPECT_EQ(opOf(op("<show><global-protect-gateway><gateway/></global-protect-gateway></show>")), Op::GpGateways);
    const json r = readOp(Op::GpGateways, ok("<entry><gateway-name>GW</gateway-name><tunnel-interface>tunnel.14</tunnel-interface>"
        "<local-address-ip>211.0.0.1</local-address-ip><encap-interface>ethernet1/2</encap-interface><configs>"
        "<entry><ip-pool><member>172.16.1.1 - 172.16.1.20</member></ip-pool></entry>"
        "<entry><ip-pool><member>172.16.2.1 - 172.16.2.20</member></ip-pool></entry></configs></entry>"));
    ASSERT_EQ(r["list"].size(), 1u);
    EXPECT_EQ(r["list"][0], (json{{"name", "GW"}, {"interface", "ethernet1/2"}, {"local_ip", "211.0.0.1"},
                                  {"tunnel_interface", "tunnel.14"},
                                  {"pools", {"172.16.1.1 - 172.16.1.20", "172.16.2.1 - 172.16.2.20"}}}));
}

TEST(ReadOp, GpUsersAreAlsoCountedPerGateway)
{
    const json r = readOp(Op::GpStats, ok("<Gateway><name>a</name><CurrentUsers>2</CurrentUsers></Gateway>"
                                          "<Gateway><name>b</name><CurrentUsers>0</CurrentUsers></Gateway>"
                                          "<TotalCurrentUsers>2</TotalCurrentUsers>"));
    EXPECT_EQ(r["gp_gateway_users"], (json{{"a", 2}, {"b", 0}}));
}

TEST(ReadOp, VpnGatewaysSplitTheAddressFromTheIdentity)
{
    EXPECT_EQ(opOf(op("<show><vpn><gateway></gateway></vpn></show>")), Op::VpnGateways);
    const json r = readOp(Op::VpnGateways, ok("<entries>"
        "<entry><name>VINA2</name><v1><peer-id>103.0.0.5(ipaddr:172.31.13.5)</peer-id><local-id>211.0.0.1</local-id></v1></entry>"
        "<entry><name>Dev</name><v1><peer-id>(email:a@b.c)</peer-id><local-id>211.0.0.1(email:d@b.c)</local-id></v1></entry>"
        "</entries>"));
    ASSERT_EQ(r["list"].size(), 2u);
    EXPECT_EQ(r["list"][0], (json{{"name", "VINA2"}, {"peer", "103.0.0.5"}, {"peer_id", "172.31.13.5"}, {"local", "211.0.0.1"}}));
    EXPECT_FALSE(r["list"][1].contains("peer"));
    EXPECT_EQ(r["list"][1]["peer_id"], "a@b.c");
}

TEST(TunnelRuns, ProxyIdsAreOneTunnel)
{
    const auto flow = [](const std::string& name, const std::string& state) {
        return json{{"name", name}, {"state", state}, {"up", state == "active"}, {"peer", "1.1.1.1"}, {"outer", "ethernet1/2"}};
    };
    const json r = tunnelRuns(json::array({flow("hq:A", "active"), flow("hq:B", "init"), flow("up", "active"),
                                           flow("backup:A", "init"), flow("backup:B", "init"),
                                           flow("broken:A", "init"), flow("broken:B", "inactive")}));
    ASSERT_EQ(r.size(), 4u);
    EXPECT_EQ(r["hq"]["state"], "partial");
    EXPECT_EQ(r["hq"]["up"], 1);
    EXPECT_EQ(r["hq"]["total"], 2);
    EXPECT_EQ(r["hq"]["outer"], "ethernet1/2");
    EXPECT_EQ(r["up"]["state"], "up");
    EXPECT_EQ(r["backup"]["state"], "idle");
    EXPECT_EQ(r["broken"]["state"], "down");
}

TEST(CutBody, KeepsEveryCompleteEntry)
{
    const std::string whole = "<?xml version=\"1.0\"?><response status=\"success\"><result><IPSec>"
                              "<entry><name>a</name><state>active</state><x/></entry>"
                              "<entry><name>b</name><note><![CDATA[1 < 2]]></note><state>init</state></entry></IPSec></result></response>";
    const std::string cut = whole.substr(0, whole.find("<entry><name>b") + 20);
    EXPECT_EQ(readOp(Op::VpnFlow, wholeEntries(cut))["list"].size(), 1u);
    EXPECT_EQ(readOp(Op::VpnFlow, wholeEntries(whole.substr(0, whole.size() - 12)))["list"].size(), 2u);
    EXPECT_EQ(wholeEntries("<response status=\"success\"><result><IPSec><ent"), "");
    EXPECT_EQ(wholeEntries(""), "");
}

TEST(Peers, AnAddressOnAnotherFirewallIsThatFirewall)
{
    json m = estate({firewall("a", "10.0.0.1", "203.0.113.1/28"), firewall("b", "10.0.0.2", "203.0.113.2/28")},
                    {link("a", "external", "203.0.113.2"), link("a", "external", "203.0.113.1"),
                     link("b", "external", "198.51.100.9")});
    resolvePeers(m);
    const json& l = m["ngfw"]["links"];
    EXPECT_EQ(l[0]["kind"], "managed");
    EXPECT_EQ(l[0]["peer_device"], "b");
    EXPECT_EQ(l[0]["label"], "fw-b");
    EXPECT_EQ(l[1]["kind"], "external");
    EXPECT_EQ(l[2]["kind"], "external");
}

TEST(Peers, AnAddressATenantPublishesIsThatTenant)
{
    const json tenant = {{"name", "BH"}, {"egress", {{"result", {{{"address_details", {{{"address", "34.1.2.3"}}}}}}}}}};
    json m = estate({firewall("a", "10.0.0.1", "203.0.113.1/28")}, {link("a", "external", "34.1.2.3")}, {tenant});
    resolvePeers(m);
    EXPECT_EQ(m["ngfw"]["links"][0]["kind"], "remote_network");
    EXPECT_EQ(m["ngfw"]["links"][0]["tenant"], "BH");
}

TEST(Peers, AServiceConnectionOnlyPrismaReportsIsAddedOnce)
{
    const json tenant = {{"name", "BH"}, {"sc", {{"connections", {{{"name", "hq"}, {"linked_device", "a"},
                                                                    {"linked_interface", "ethernet1/1"}},
                                                                   {{"name", "lab"}, {"linked_device", ""}}}}}}};
    json m = estate({firewall("a", "10.0.0.1", "203.0.113.1/28")}, json::array(), {tenant});
    resolvePeers(m);
    ASSERT_EQ(m["ngfw"]["links"].size(), 1u);
    EXPECT_EQ(m["ngfw"]["links"][0]["label"], "hq");
    EXPECT_EQ(m["ngfw"]["links"][0]["device"], "a");

    json known = estate({firewall("a", "10.0.0.1", "203.0.113.1/28")},
                        {link("a", "service_connection", "hq.kr.sc.tok.gpcloudservice.com", "tok")}, {tenant});
    resolvePeers(known);
    EXPECT_EQ(known["ngfw"]["links"].size(), 1u);
}

namespace
{

json tunnel(const std::string& device, const std::string& name, const std::string& local, const std::string& peer,
            const std::string& inner = "")
{
    return {{"device", device}, {"device_name", "fw-" + device}, {"kind", "external"}, {"tunnel", name},
            {"local_ip", local}, {"peer", peer}, {"label", peer}, {"tunnel_interface", inner}, {"state", "up"}};
}

json pairsOf(json& m)
{
    resolvePeers(m);
    pairTunnels(m["ngfw"]);
    return m["ngfw"]["pairs"];
}

}

TEST(Pairs, TwoReportsOfOneTunnelAreOneTunnel)
{
    json m = estate({firewall("a", "", "203.0.113.1/28"), firewall("b", "", "203.0.113.2/28")},
                    {tunnel("a", "to-b", "203.0.113.1", "203.0.113.2"), tunnel("b", "to-a", "203.0.113.2", "203.0.113.1"),
                     tunnel("a", "partner", "203.0.113.1", "198.51.100.9")});
    const json p = pairsOf(m);
    ASSERT_EQ(p.size(), 1u);
    EXPECT_EQ(p[0]["a"]["tunnel"], "to-b");
    EXPECT_EQ(p[0]["b"]["tunnel"], "to-a");
    EXPECT_EQ(m["ngfw"]["links"][2]["kind"], "external");
}

TEST(Pairs, ANatIsSeenThroughByTunnelSubnetOrByIdentity)
{
    json a = firewall("a", "", "203.0.113.1/28"), b = firewall("b", "", "172.31.13.5/29");
    const json links = {tunnel("a", "to-b", "203.0.113.1", "198.51.100.5", "tunnel.5"),
                        tunnel("b", "to-a", "172.31.13.5", "203.0.113.1", "tunnel.22")};

    json unknown = estate({a, b}, links);
    const json alone = pairsOf(unknown);
    ASSERT_EQ(alone.size(), 1u);
    EXPECT_EQ(alone[0]["a"]["device"], "b");
    EXPECT_EQ(alone[0]["b"]["interface"], "ethernet1/1");
    EXPECT_EQ(alone[0]["b"]["tunnel"], "");
    EXPECT_EQ(unknown["ngfw"]["links"][0]["kind"], "external");

    json numberedA = a, numberedB = b;
    numberedA["interfaces"]["list"].push_back({{"name", "tunnel.5"}, {"addresses", {"169.254.12.2/30"}}});
    numberedB["interfaces"]["list"].push_back({{"name", "tunnel.22"}, {"addresses", {"169.254.12.1/30"}}});
    json numbered = estate({numberedA, numberedB}, links);
    const json bySubnet = pairsOf(numbered);
    ASSERT_EQ(bySubnet.size(), 1u);
    EXPECT_EQ(numbered["ngfw"]["links"][0]["kind"], "managed");
    EXPECT_EQ(numbered["ngfw"]["links"][0]["peer_device"], "b");
    EXPECT_EQ(numbered["ngfw"]["links"][0]["label"], "fw-b");

    json identified = links;
    identified[0]["peer_id"] = "172.31.13.5";
    json withId = estate({a, b}, identified);
    const json byId = pairsOf(withId);
    ASSERT_EQ(byId.size(), 1u);
    EXPECT_FALSE(byId[0]["b"]["tunnel"].get<std::string>().empty());
}

TEST(Pairs, AStandbyMemberIsNotAnEnd)
{
    json active = firewall("a1", "", "203.0.113.1/28"), standby = firewall("a2", "", "203.0.113.1/28");
    standby["ha"] = {{"enabled", true}, {"state", "passive"}};
    json m = estate({standby, active, firewall("b", "", "203.0.113.2/28")},
                    {tunnel("a2", "to-b", "203.0.113.1", "203.0.113.2"), tunnel("a1", "to-b", "203.0.113.1", "203.0.113.2"),
                     tunnel("b", "to-a", "203.0.113.2", "203.0.113.1")});
    const json p = pairsOf(m);
    ASSERT_EQ(p.size(), 1u);
    EXPECT_EQ(p[0]["a"]["device"], "a1");
    EXPECT_EQ(p[0]["b"]["device"], "b");
}

TEST(HaPair, MembersPointAtEachOtherByManagementAddress)
{
    json d = json::array({firewall("a", "10.0.0.1:8443", ""), firewall("b", "10.0.0.2", ""), firewall("c", "10.0.0.3", "")});
    d[0]["ha"] = {{"enabled", true}, {"mgmt_ip", "10.0.0.1/24"}, {"peer_ip", "10.0.0.2/24"}};
    d[1]["ha"] = {{"enabled", true}, {"mgmt_ip", "10.0.0.2/24"}, {"peer_ip", "10.0.0.1/24"}};
    d[2]["ha"] = {{"enabled", true}, {"mgmt_ip", "10.0.0.3/24"}, {"peer_ip", "10.0.0.4/24"}};
    pairHa(d);
    EXPECT_EQ(d[0]["ha"]["peer_device"], "b");
    EXPECT_EQ(d[1]["ha"]["peer_device"], "a");
    EXPECT_FALSE(d[2]["ha"].contains("peer_device"));
}

TEST(Shape, FollowsTheFanOut)
{
    const json a = firewall("a", "", ""), b = firewall("b", "", "");
    const auto shape = [](const json& devices, const json& links) {
        return shapeOf({{"devices", devices}, {"links", links}})["kind"].get<std::string>();
    };
    EXPECT_EQ(shape({a, b}, json::array({link("a", "external", "1.1.1.1")})), "flat");
    EXPECT_EQ(shape({a, b}, json::array({link("a", "service_connection", "x", "t")})), "edge");
    EXPECT_EQ(shape({a, b}, json::array({link("a", "service_connection", "x", "t"),
                                         link("b", "service_connection", "y", "t")})), "sase_hub");
    EXPECT_EQ(shape({a, b}, json::array({link("a", "service_connection", "x", "t"),
                                         link("a", "remote_network", "y", "u")})), "ngfw_hub");
}

TEST(Fit, SecurityRulesGoBeforeAnythingDrawn)
{
    json devices = json::array();
    for (int i = 0; i < 4; ++i)
    {
        json d = {{"oid", std::to_string(i)},
                  {"interfaces", {{"total", 3}, {"list", json::array({{{"name", "ethernet1/1"}}, {{"name", "ethernet1/2"}}, {{"name", "ethernet1/3"}}})}}},
                  {"security", {{"total", 1500}, {"list", json::array()}}}};
        for (int k = 0; k < 1500; ++k)
            d["security"]["list"].push_back({{"name", "rule-" + std::to_string(k)}, {"comment", std::string(200, 'x')}});
        devices.push_back(std::move(d));
    }
    json m = estate(std::move(devices), json::array());
    ASSERT_GT(m.dump().size(), 1000000u);
    fitWithin(m, 1000000);
    EXPECT_LE(m.dump().size(), 1000000u);
    const json& d0 = m["ngfw"]["devices"][0];
    EXPECT_EQ(d0["security"]["cut"], true);
    EXPECT_EQ(d0["security"]["total"], 1500);
    EXPECT_LT(d0["security"]["list"].size(), 1500u);
    EXPECT_EQ(d0["interfaces"]["list"].size(), 3u);
    EXPECT_FALSE(d0["interfaces"].contains("cut"));
}

TEST(Fit, ShortensListsButKeepsEveryFirewallAndItsTotals)
{
    json devices = json::array();
    for (int i = 0; i < 30; ++i)
    {
        json d = {{"oid", std::to_string(i)}, {"interfaces", {{"total", 300}, {"list", json::array()}}}};
        for (int k = 0; k < 300; ++k)
            d["interfaces"]["list"].push_back({{"name", "ethernet1/" + std::to_string(k)}, {"comment", std::string(100, 'x')}});
        devices.push_back(std::move(d));
    }
    json m = estate(std::move(devices), json::array());
    ASSERT_GT(m.dump().size(), 1000000u);
    fitWithin(m, 500000);
    EXPECT_LE(m.dump().size(), 500000u);
    ASSERT_EQ(m["ngfw"]["devices"].size(), 30u);
    EXPECT_EQ(m["ngfw"]["devices"][0]["interfaces"]["total"], 300);
    EXPECT_EQ(m["ngfw"]["devices"][0]["interfaces"]["cut"], true);

    json small = estate(json::array({firewall("a", "", "1.1.1.1")}), json::array());
    const json before = small;
    fitWithin(small, 500000);
    EXPECT_EQ(small, before);
}
