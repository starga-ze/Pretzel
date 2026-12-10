// topologyd: the firewall's operational answers (NgfwOps), and what holds across several firewalls
// (NgfwEstate).

#include "service/topology/NgfwEstate.h"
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

// ── Which command an endpoint runs ────────────────────────────────────────────────────────────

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

// ── What the answers say ──────────────────────────────────────────────────────────────────────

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

// ── Across firewalls ──────────────────────────────────────────────────────────────────────────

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
    EXPECT_EQ(l[1]["kind"], "external");   // its own address is not another firewall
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

TEST(HaPair, MembersPointAtEachOtherByManagementAddress)
{
    json d = json::array({firewall("a", "10.0.0.1:8443", ""), firewall("b", "10.0.0.2", ""), firewall("c", "10.0.0.3", "")});
    d[0]["ha"] = {{"enabled", true}, {"mgmt_ip", "10.0.0.1/24"}, {"peer_ip", "10.0.0.2/24"}};
    d[1]["ha"] = {{"enabled", true}, {"mgmt_ip", "10.0.0.2/24"}, {"peer_ip", "10.0.0.1/24"}};
    d[2]["ha"] = {{"enabled", true}, {"mgmt_ip", "10.0.0.3/24"}, {"peer_ip", "10.0.0.4/24"}};
    pairHa(d);
    EXPECT_EQ(d[0]["ha"]["peer_device"], "b");
    EXPECT_EQ(d[1]["ha"]["peer_device"], "a");
    EXPECT_FALSE(d[2]["ha"].contains("peer_device"));   // its peer is not registered here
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
