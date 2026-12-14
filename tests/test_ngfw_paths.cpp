#include "service/topology/NgfwModel.h"
#include "service/topology/NgfwOps.h"
#include "service/topology/NgfwPaths.h"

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

std::string route(const std::string& router, const std::string& destination, const std::string& nexthop,
                  const std::string& flags, const std::string& interfaceName)
{
    return "<entry><virtual-router>" + router + "</virtual-router><destination>" + destination +
           "</destination><nexthop>" + nexthop + "</nexthop><metric>10</metric><flags>" + flags +
           "</flags><age></age><interface>" + interfaceName + "</interface><route-table>unicast</route-table></entry>";
}

json port(const std::string& name, const std::string& zone, const std::string& ip, const std::string& role,
          const std::string& router = "default")
{
    return {{"name", name}, {"zone", zone}, {"router", router}, {"role", role}, {"addresses", {ip}}};
}

json nat(const std::string& rules)
{
    return readNatRules(fromConfigXml(ok("<rules>" + rules + "</rules>")));
}

std::string hide(const std::string& name, const std::string& from, const std::string& to, const std::string& source,
                 const std::string& extra = "")
{
    return "<entry name=\"" + name + "\"><source-translation><dynamic-ip-and-port><interface-address>"
           "<ip>203.0.113.2/28</ip><interface>ethernet1/2</interface></interface-address></dynamic-ip-and-port>"
           "</source-translation><to><member>" + to + "</member></to><from><member>" + from + "</member></from>"
           "<source><member>" + source + "</member></source><destination><member>any</member></destination>"
           "<service>any</service>" + extra + "</entry>";
}

const json kPorts = {port("ethernet1/1", "Trust", "192.168.1.1/23", "lan"),
                     port("ethernet1/2", "Untrust", "203.0.113.2/28", "wan"),
                     port("ethernet1/3", "Untrust", "198.51.100.2/29", "wan", "backup")};
const json kNone = json::array();
const json kNoRoutes = json::object();

json ways(const json& ports, const json& routes, const json& natRules, const json& pbf = kNone,
          std::unordered_map<std::string, std::string> outer = {}, std::vector<std::string> gp = {})
{
    return pathsOut(PathInputs{ports, routes, natRules, pbf, std::move(outer), std::move(gp)});
}

}

TEST(PortSide, APortalOnTheInsideAddressDoesNotMakeItAnEdge)
{
    PortUse use;
    use.globalProtect = true;
    use.anotherWayOut = true;
    EXPECT_EQ(interfaceRole("ethernet1/1", {"192.168.1.1/23"}, use), IfRole::Lan);

    use.anotherWayOut = false;
    EXPECT_EQ(interfaceRole("ethernet1/1", {"192.168.1.1/23"}, use), IfRole::Edge);
}

TEST(PortSide, ADefaultRouteOrASiteVpnPutsAPrivateAddressOutside)
{
    PortUse route, vpn;
    route.defaultRoute = route.anotherWayOut = true;
    vpn.vpn = vpn.anotherWayOut = true;
    EXPECT_EQ(interfaceRole("ethernet1/2", {"10.0.0.2/24"}, route), IfRole::Edge);
    EXPECT_EQ(interfaceRole("ethernet1/2", {"10.0.0.2/24"}, vpn), IfRole::Edge);
    EXPECT_EQ(interfaceRole("ethernet1/2", {"10.0.0.2/24"}, {}), IfRole::Lan);
}

TEST(PortSide, NamesAndAddressesComeFirst)
{
    PortUse all{true, true, true, true};
    EXPECT_EQ(interfaceRole("loopback.1", {"203.0.113.9"}, all), IfRole::Loopback);
    EXPECT_EQ(interfaceRole("tunnel.1", {"169.254.0.1/30"}, all), IfRole::Tunnel);
    EXPECT_EQ(interfaceRole("ethernet1/5", {}, all), IfRole::Unknown);
    EXPECT_EQ(interfaceRole("ethernet1/5", {"203.0.113.9/29"}, {}), IfRole::Wan);
}

TEST(Gateways, TheTunnelUsersAreOnIsInTheConfiguration)
{
    const auto gws = readGpGateways(fromConfigXml(ok(
        "<global-protect-gateway><entry name=\"GW\"><remote-user-tunnel>tunnel.14</remote-user-tunnel><tunnel-mode>yes</tunnel-mode></entry>"
        "<entry name=\"internal\"/></global-protect-gateway>")));
    ASSERT_EQ(gws.size(), 2u);
    EXPECT_EQ(gws[0].tunnelInterface, "tunnel.14");
    EXPECT_EQ(gws[1].tunnelInterface, "");
}

namespace
{

std::string publish(const std::string& name, const std::string& from, const std::string& destination,
                    const std::string& target, const std::string& service = "any", const std::string& extra = "")
{
    return "<entry name=\"" + name + "\"><destination-translation><translated-address>" + target +
           "</translated-address></destination-translation><from><member>" + from + "</member></from><to><member>Untrust</member></to>"
           "<source><member>any</member></source><destination><member>" + destination + "</member></destination><service>" + service +
           "</service>" + extra + "</entry>";
}

}

TEST(Published, AnInsidePortalIsReachedByTheAddressItsNatRuleGivesIt)
{
    Addresses objects;
    readAddresses(fromConfigXml(ok("<address><entry name=\"GP-public\"><ip-netmask>203.0.113.9/32</ip-netmask></entry>"
                                   "<entry name=\"FW-trust\"><ip-netmask>192.168.1.1</ip-netmask></entry>"
                                   "<entry name=\"site\"><fqdn>example.com</fqdn></entry></address>")), objects);
    EXPECT_EQ(objects.size(), 2u);

    const std::string rules = "<rules>" +
        publish("off", "Untrust", "203.0.113.1", "192.168.1.1", "any", "<disabled>yes</disabled>") +
        publish("u-turn", "Trust", "203.0.113.2", "192.168.1.1") +
        publish("ssh", "Untrust", "203.0.113.3", "192.168.1.1", "tcp-22") +
        publish("gp", "Untrust", "GP-public", "FW-trust", "service-https") +
        publish("web", "Untrust", "203.0.113.4", "192.168.1.80") +
        publish("named", "Untrust", "203.0.113.5", "no-such-object") + "</rules>";
    const json list = readNatRules(fromConfigXml(ok(rules)), objects);
    EXPECT_EQ(publishedAs(list, "192.168.1.1/23", {"Untrust"}), (json{{"address", "203.0.113.9"}, {"rule", "gp"},
        {"rules", {{{"rule", "ssh"}, {"service", "tcp-22"}, {"port", ""}}, {{"rule", "gp"}, {"service", "service-https"}, {"port", ""}}}}}));
    EXPECT_TRUE(publishedAs(list, "192.168.1.99", {"Untrust"}).is_null());
    EXPECT_TRUE(publishedAs(list, "", {"Untrust"}).is_null());
    EXPECT_EQ(unresolvedTargets(list), 1);

    const json bare = readNatRules(fromConfigXml(ok(rules)));
    EXPECT_EQ(publishedAs(bare, "192.168.1.1", {"Untrust"})["rule"], "ssh");
    EXPECT_EQ(unresolvedTargets(bare), 2);
}

TEST(Published, AddressObjectsAreReadFromTheFirewallAndTheSharedList)
{
    const auto xpath = [](const std::string& x) { return json{{"path", "/api/"}, {"params", {{{"name", "xpath"}, {"value", x}}}}}; };
    EXPECT_EQ(resourcePath(xpath("/config/devices/entry[@name='localhost.localdomain']/vsys/entry/address")), "/Objects/Addresses");
    EXPECT_EQ(resourcePath(xpath("/config/shared/address")), "/Objects/Addresses");
}

TEST(Reach, EverythingInTheTunnelIsTheInternetAndTheNetworksInside)
{
    json ports = {port("ethernet1/1", "Trust", "192.168.1.1/23", "lan", "Default"), port("ethernet1/2", "Untrust", "203.0.113.1/28", "wan", "Default"),
                  port("ethernet1/3", "Other", "172.31.0.1/24", "lan", "Elsewhere"), port("tunnel.1", "VPN", "", "tunnel", "Default"),
                  port("tunnel.2", "GP", "10.200.0.1/24", "tunnel", "Default"), port("tunnel.3", "VPN", "169.254.0.1/30", "tunnel", "Default")};
    const json routes = {{"networks", {{"ethernet1/1", {{"list", {"10.0.0.0/8"}}}}, {"tunnel.1", {{"list", {"172.16.0.0/24"}}}}}}};
    const json nat = readNatRules(fromConfigXml(ok(
        "<rules><entry name=\"itself\"><from><member>GP</member></from><to><member>Trust</member></to><source><member>any</member></source>"
        "<destination><member>192.168.1.1</member></destination><service>any</service></entry>"
        "<entry name=\"hide\"><source-translation><dynamic-ip-and-port><interface-address><ip>192.168.1.1/23</ip><interface>ethernet1/1</interface></interface-address>"
        "</dynamic-ip-and-port></source-translation><from><member>GP</member></from><to><member>Trust</member></to><source><member>any</member></source>"
        "<destination><member>any</member></destination><service>any</service></entry></rules>")));
    const PathInputs in{ports, routes, nat, kNone, {{"tunnel.1", "ethernet1/2"}}, {"tunnel.2"}};

    const json all = reachOf(in, "tunnel.2", true, {});
    EXPECT_EQ(all["internet"], true);
    ASSERT_EQ(all["inside"].size(), 2u);
    EXPECT_EQ(all["inside"][0]["to"], "ethernet1/1");
    EXPECT_EQ(all["inside"][0]["networks"], (json{"10.0.0.0/8", "192.168.0.0/23"}));
    EXPECT_EQ(all["inside"][0]["nat"]["rule"], "hide");
    EXPECT_EQ(all["inside"][0]["nat"]["addresses"], (json{"192.168.1.1"}));
    EXPECT_EQ(all["inside"][1]["tunnel"], "tunnel.1");
    EXPECT_EQ(all["inside"][1]["to"], "ethernet1/2");

    const json some = reachOf(in, "tunnel.2", false, {"10.1.0.0/16", "172.16.0.0/16", "192.168.77.0/24", "name"});
    EXPECT_EQ(some["internet"], false);
    ASSERT_EQ(some["inside"].size(), 2u);
    EXPECT_EQ(some["inside"][0]["networks"], (json{"10.1.0.0/16"}));
    EXPECT_EQ(some["inside"][1]["networks"], (json{"172.16.0.0/24"}));
    EXPECT_EQ(some["unrouted"], (json{"192.168.77.0/24"}));
    EXPECT_EQ(reachOf(in, "tunnel.2", false, {"198.51.100.0/24"})["online"], (json{"198.51.100.0/24"}));
    EXPECT_EQ(reachOf(in, "tunnel.2", false, {"203.0.113.5/32"})["internet"], true);
    EXPECT_TRUE(reachOf(in, "tunnel.99", true, {})["inside"].empty());
}

TEST(Gateways, OneGroupWithoutSplitTunnellingMakesItEverything)
{
    const auto gateway = [](const std::string& groups)
    {
        return readGpGateways(fromConfigXml(ok("<global-protect-gateway><entry name=\"G\"><remote-user-tunnel>tunnel.2</remote-user-tunnel>"
                                               "<remote-user-tunnel-configs>" + groups + "</remote-user-tunnel-configs></entry></global-protect-gateway>")))[0];
    };
    const std::string split = "<entry name=\"a\"><ip-pool><member>10.200.0.0/24</member></ip-pool><split-tunneling><access-route>"
                              "<member>10.1.0.0/16</member><member>10.2.0.0/16</member></access-route></split-tunneling></entry>";
    EXPECT_FALSE(gateway(split).everything);
    EXPECT_EQ(gateway(split).access, (std::vector<std::string>{"10.1.0.0/16", "10.2.0.0/16"}));
    EXPECT_EQ(gateway(split).pools, (std::vector<std::string>{"10.200.0.0/24"}));
    EXPECT_TRUE(gateway(split + "<entry name=\"b\"><ip-pool><member>10.201.0.0/24</member></ip-pool></entry>").everything);
    EXPECT_TRUE(gateway("<entry name=\"c\"><split-tunneling><access-route><member>0.0.0.0/0</member></access-route></split-tunneling></entry>").everything);
}

TEST(Routes, DefaultsKeepTheirRouterAndWhetherTheyAreInUse)
{
    EXPECT_EQ(opOf({{"path", "/api/"}, {"params", {{{"name", "cmd"}, {"value", "<show><routing><route></route></routing></show>"}}}}}), Op::Routes);

    const json r = readOp(Op::Routes, ok("<flags>flags: A:active</flags>" +
        route("default", "0.0.0.0/0", "vr backup", "  S   ", "default/i3") +
        route("default", "0.0.0.0/0", "203.0.113.1", "A S   ", "ethernet1/2") +
        route("default", "::/0", "2001:db8::1", "A S   ", "ethernet1/2") +
        route("default", "192.168.0.0/23", "192.168.1.1", "A C   ", "ethernet1/1") +
        route("default", "192.168.1.1/32", "0.0.0.0", "A H   ", "") +
        route("default", "10.20.0.0/16", "192.168.1.254", "A S   ", "ethernet1/1") +
        route("default", "10.30.0.0/16", "192.168.1.254", "  S   ", "ethernet1/1") +
        route("default", "10.40.0.0/16", "0.0.0.0", "A S   ", "tunnel.1")));
    ASSERT_EQ(r["defaults"].size(), 2u);
    EXPECT_EQ(r["defaults"][0], (json{{"router", "default"}, {"active", false}, {"next_router", "backup"}, {"metric", 10}}));
    EXPECT_EQ(r["defaults"][1], (json{{"router", "default"}, {"active", true}, {"nexthop", "203.0.113.1"},
                                      {"interface", "ethernet1/2"}, {"metric", 10}}));
    EXPECT_EQ(r["networks"], (json{{"ethernet1/1", {{"total", 1}, {"list", {"10.20.0.0/16"}}}},
                                   {"tunnel.1", {{"total", 1}, {"list", {"10.40.0.0/16"}}}}}));

    const json& e11 = r["routes"]["ethernet1/1"];
    EXPECT_EQ(e11["total"], 3);
    EXPECT_EQ(e11["list"][0], (json{{"destination", "192.168.0.0/23"}, {"protocol", "connected"}, {"active", true},
                                    {"router", "default"}, {"nexthop", "192.168.1.1"}, {"metric", 10}}));
    EXPECT_EQ(e11["list"][2]["destination"], "10.30.0.0/16");
    EXPECT_EQ(e11["list"][2]["active"], false);
    EXPECT_EQ(r["routes"]["ethernet1/2"]["total"], 1);
    EXPECT_FALSE(r["routes"]["tunnel.1"]["list"][0].contains("nexthop"));
    EXPECT_FALSE(r["routes"].contains("default/i3"));
}

TEST(Routes, TheAdvancedEngineAnswersInJson)
{
    EXPECT_EQ(opOf({{"path", "/api/"}, {"params", {{{"name", "cmd"}, {"value", "<show><advanced-routing><route></route></advanced-routing></show>"}}}}}), Op::Routes);

    const std::string body = R"({"Default": {
        "0.0.0.0/0": [
          {"prefix":"0.0.0.0/0","protocol":"static","vrfName":"Default","selected":true,"metric":10,
           "nexthops":[{"fib":true,"ip":"203.0.113.1","interfaceName":"ethernet1/2","active":true}]},
          {"prefix":"0.0.0.0/0","protocol":"static","metric":20,
           "nexthops":[{"ip":"198.51.100.1","interfaceName":"ethernet1/3"}]}],
        "192.168.0.0/23": [{"protocol":"connected","selected":true,"nexthops":[{"interfaceName":"ethernet1/1","active":true}]}],
        "10.20.0.0/16": [{"protocol":"static","selected":true,"nexthops":[{"ip":"192.168.1.254","interfaceName":"ethernet1/1","active":true}]}]},
      "VR": {"::/0": [{"protocol":"static","selected":true,"nexthops":[{"interfaceName":"ethernet1/2","active":true}]}]}})";
    for (const std::string& answer : {"<json>" + body + "</json>", body})
    {
        const json r = readOp(Op::Routes, ok(answer));
        ASSERT_EQ(r["defaults"].size(), 2u) << r.dump();
        EXPECT_EQ(r["defaults"][0], (json{{"router", "Default"}, {"active", true}, {"nexthop", "203.0.113.1"},
                                          {"interface", "ethernet1/2"}, {"metric", 10}}));
        EXPECT_EQ(r["defaults"][1]["active"], false);
        EXPECT_EQ(r["networks"], (json{{"ethernet1/1", {{"total", 1}, {"list", {"10.20.0.0/16"}}}}}));
        EXPECT_EQ(r["advanced"], true);
        EXPECT_EQ(r["routes"]["ethernet1/1"]["total"], 2);
        EXPECT_EQ(r["routes"]["ethernet1/3"]["list"][0], (json{{"destination", "0.0.0.0/0"}, {"protocol", "static"}, {"active", false},
                                                              {"router", "Default"}, {"nexthop", "198.51.100.1"}, {"metric", 20}}));
    }
}

TEST(Routes, TheAdvancedEngineNamesTheNextRouterAsTheInterface)
{
    const json r = readOp(Op::Routes, ok(R"(<json>{
      "Default": {"172.16.118.0/24": [{"protocol":"static","selected":true,"nexthops":[{"directlyConnected":true,"interfaceName":"VR","active":true}]}],
                  "0.0.0.0/0": [{"protocol":"static","selected":true,"nexthops":[{"directlyConnected":true,"interfaceName":"VR","active":true}]}]},
      "VR": {"0.0.0.0/0": [{"protocol":"static","selected":true,"nexthops":[
                {"directlyConnected":true,"interfaceName":"tunnel.1122","active":true},{"directlyConnected":true,"interfaceName":"tunnel.1123","active":true}]}]}}</json>)"));
    EXPECT_TRUE(r["networks"].empty());
    EXPECT_EQ(r["defaults"][0], (json{{"router", "Default"}, {"active", true}, {"next_router", "VR"}}));

    json ports = {port("ethernet1/1", "Trust", "192.168.1.1/23", "lan", "Default")};
    const json out = ways(ports, r, kNone, kNone, {{"tunnel.1122", "ethernet1/2"}});
    ASSERT_EQ(out.size(), 2u);
    EXPECT_EQ(out[0]["tunnel"], "tunnel.1122");
    EXPECT_EQ(out[0]["to"], "ethernet1/2");
    EXPECT_EQ(out[0]["via"], (json{"Default", "VR"}));
    EXPECT_EQ(out[1]["tunnel"], "tunnel.1123");
    EXPECT_EQ(out[1]["to"], "");
}

TEST(Routes, AnEmptyTableIsNoAnswer)
{
    EXPECT_TRUE(readOp(Op::Routes, ok("")).empty());
    EXPECT_TRUE(readOp(Op::Routes, ok("<flags>flags: A:active</flags>")).empty());
    EXPECT_TRUE(readOp(Op::Routes, ok("<json>{}</json>")).empty());
    EXPECT_TRUE(readOp(Op::Routes, ok("<json>{\"Default\": {\"0.0.0.0/0\": [3, {\"nexthops\": 1}]}}</json>")).empty());
    EXPECT_TRUE(readOp(Op::Routes, ok("<json>{ cut off</json>")).empty());
}

TEST(Paths, WithoutATableTheNatRuleLeadsThroughAnotherRouterToo)
{
    json ports = kPorts;
    ports[0]["router"] = "Default";
    ports[1]["router"] = "VR";
    const json out = ways(ports, kNoRoutes, nat(hide("out", "Trust", "Untrust", "any", "<to-interface>ethernet1/2</to-interface>")));
    ASSERT_EQ(out.size(), 1u);
    EXPECT_EQ(out[0]["to"], "ethernet1/2");
    EXPECT_EQ(out[0]["by"], "nat");
}

TEST(Paths, TheDefaultRouteInUseComesFirstAndTheNextRouterIsFollowed)
{
    const json routes = readOp(Op::Routes, ok(
        route("default", "0.0.0.0/0", "vr backup", "  S   ", "default/i3") +
        route("default", "0.0.0.0/0", "203.0.113.1", "A S   ", "ethernet1/2") +
        route("backup", "0.0.0.0/0", "198.51.100.1", "A S   ", "ethernet1/3")));
    const json out = ways(kPorts, routes, kNone);
    ASSERT_EQ(out.size(), 2u);
    EXPECT_EQ(out[0]["to"], "ethernet1/2");
    EXPECT_EQ(out[0]["state"], "active");
    EXPECT_EQ(out[0]["nexthop"], "203.0.113.1");
    EXPECT_EQ(out[1]["to"], "ethernet1/3");
    EXPECT_EQ(out[1]["state"], "standby");
    EXPECT_EQ(out[1]["via"], (json{"default", "backup"}));
    EXPECT_FALSE(out[0].contains("nat"));
}

TEST(Paths, EqualCostRoutesAreBothInUseAndALoopEnds)
{
    const json both = readOp(Op::Routes, ok(
        route("default", "0.0.0.0/0", "203.0.113.1", "A S E ", "ethernet1/2") +
        route("default", "0.0.0.0/0", "198.51.100.1", "A S E ", "ethernet1/3")));
    const json out = ways(kPorts, both, kNone);
    ASSERT_EQ(out.size(), 2u);
    EXPECT_EQ(out[0]["state"], "active");
    EXPECT_EQ(out[1]["state"], "active");

    const json loop = readOp(Op::Routes, ok(
        route("default", "0.0.0.0/0", "vr backup", "A S   ", "") + route("backup", "0.0.0.0/0", "vr default", "A S   ", "")));
    EXPECT_TRUE(ways(kPorts, loop, kNone).empty());
}

TEST(Paths, ADefaultRouteIntoATunnelLeavesByTheTunnelsPort)
{
    const json routes = readOp(Op::Routes, ok(route("default", "0.0.0.0/0", "0.0.0.0", "A S   ", "tunnel.9")));
    const json out = ways(kPorts, routes, kNone, kNone, {{"tunnel.9", "ethernet1/2"}});
    ASSERT_EQ(out.size(), 1u);
    EXPECT_EQ(out[0]["to"], "ethernet1/2");
    EXPECT_EQ(out[0]["tunnel"], "tunnel.9");
}

TEST(Paths, GlobalProtectUsersLeaveByTheRouterOfTheirTunnel)
{
    json ports = kPorts;
    ports.push_back(port("tunnel.2", "VPN", "10.200.0.1/24", "tunnel", "backup"));
    const json routes = readOp(Op::Routes, ok(route("backup", "0.0.0.0/0", "198.51.100.1", "A S   ", "ethernet1/3")));
    const json out = ways(ports, routes, kNone, kNone, {}, {"tunnel.2"});
    ASSERT_EQ(out.size(), 1u);
    EXPECT_EQ(out[0]["from"], "tunnel.2");
    EXPECT_EQ(out[0]["to"], "ethernet1/3");
}

TEST(Nat, RulesAreReadWithWhatTheyTranslate)
{
    const json r = nat(
        hide("out", "Trust", "Untrust", "any", "<to-interface>ethernet1/2</to-interface>") +
        "<entry name=\"pool\"><source-translation><dynamic-ip><translated-address><member>203.0.113.8/30</member>"
        "</translated-address></dynamic-ip></source-translation><from><member>any</member></from></entry>"
        "<entry name=\"one\"><source-translation><static-ip><translated-address>203.0.113.9</translated-address>"
        "<bi-directional>yes</bi-directional></static-ip></source-translation><disabled>yes</disabled></entry>"
        "<entry name=\"web\"><destination-translation><translated-address>192.168.1.10</translated-address>"
        "<translated-port>8443</translated-port></destination-translation><service>service-https</service></entry>");
    ASSERT_EQ(r.size(), 4u);
    EXPECT_EQ(r[0]["snat"], (json{{"kind", "interface"}, {"addresses", {"203.0.113.2"}}}));
    EXPECT_EQ(r[0]["interface"], "ethernet1/2");
    EXPECT_EQ(r[1]["snat"], (json{{"kind", "pool"}, {"addresses", {"203.0.113.8/30"}}}));
    EXPECT_EQ(r[2]["snat"], (json{{"kind", "static"}, {"addresses", {"203.0.113.9"}}}));
    EXPECT_EQ(r[2]["disabled"], true);
    EXPECT_EQ(r[3]["dnat"], (json{{"address", "192.168.1.10"}, {"port", "8443"}}));
    EXPECT_FALSE(r[3].contains("snat"));
}

TEST(Nat, RestWritesTheSameRule)
{
    const json rest = json::parse(R"({"result":{"entry":[{"@name":"out","@uuid":"x","to":{"member":["Untrust"]},
        "from":{"member":["Trust"]},"source":{"member":["any"]},"destination":{"member":["any"]},"service":"any",
        "source-translation":{"dynamic-ip-and-port":{"interface-address":{"ip":"203.0.113.2/28","interface":"ethernet1/2"}}}}]}})");
    EXPECT_EQ(readNatRules(rest), nat(hide("out", "Trust", "Untrust", "any")));
}

TEST(Nat, TheFirstRuleThatTakesTheWholeNetworkWins)
{
    const json routes = readOp(Op::Routes, ok(route("default", "0.0.0.0/0", "203.0.113.1", "A S   ", "ethernet1/2")));
    const auto hit = [&routes](const std::string& rules) { return ways(kPorts, routes, nat(rules))[0].value("nat", json()); };

    EXPECT_EQ(hit(hide("off", "Trust", "Untrust", "any", "<disabled>yes</disabled>") + hide("dmz", "DMZ", "Untrust", "any") +
                  hide("part", "Trust", "Untrust", "192.168.1.0/28") + hide("lan", "Trust", "Untrust", "192.168.0.0/16"))["rule"], "lan");
    EXPECT_EQ(hit(hide("other", "Trust", "Untrust", "10.9.0.0/16")), json());
    EXPECT_EQ(hit(hide("port", "Trust", "Untrust", "any", "<to-interface>ethernet1/3</to-interface>")), json());

    const json named = hit(hide("named", "Trust", "Untrust", "LAN-OBJECT"));
    EXPECT_EQ(named["rule"], "named");
    EXPECT_EQ(named["some"], true);
    EXPECT_EQ(named["addresses"], (json{"203.0.113.2"}));

    const json none = hit("<entry name=\"no-nat\"><from><member>Trust</member></from><to><member>any</member></to></entry>" +
                          hide("lan", "Trust", "Untrust", "any"));
    EXPECT_EQ(none["kind"], "none");
}

TEST(Nat, WithoutARoutingTableTheNatRuleSaysWhereTrafficGoes)
{
    const json out = ways(kPorts, kNoRoutes, nat(hide("out", "Trust", "Untrust", "any")));
    ASSERT_EQ(out.size(), 1u);
    EXPECT_EQ(out[0]["to"], "ethernet1/2");
    EXPECT_EQ(out[0]["by"], "nat");
    EXPECT_TRUE(ways(kPorts, kNoRoutes, kNone).empty());
}

TEST(Pbf, ARuleForAllTrafficOverrulesTheRoute)
{
    const auto rule = [](const std::string& name, const std::string& destination, const std::string& extra = "") {
        return "<entry name=\"" + name + "\"><action><forward><nexthop><ip-address>198.51.100.1</ip-address></nexthop>"
               "<egress-interface>ethernet1/3</egress-interface></forward></action><from><zone><member>Trust</member></zone></from>"
               "<source><member>any</member></source><destination><member>" + destination + "</member></destination>"
               "<application><member>any</member></application><service><member>any</member></service>" + extra + "</entry>";
    };
    const auto read = [](const std::string& rules) { return readPbfRules(fromConfigXml(ok("<rules>" + rules + "</rules>"))); };
    const json routes = readOp(Op::Routes, ok(route("default", "0.0.0.0/0", "203.0.113.1", "A S   ", "ethernet1/2")));

    const json all = ways(kPorts, routes, kNone, read(rule("isp2", "any")));
    ASSERT_EQ(all.size(), 2u);
    EXPECT_EQ(all[0]["by"], "pbf");
    EXPECT_EQ(all[0]["to"], "ethernet1/3");
    EXPECT_EQ(all[0]["rule"], "isp2");
    EXPECT_EQ(all[0]["state"], "active");
    EXPECT_EQ(all[1]["state"], "standby");

    const json part = ways(kPorts, routes, kNone, read(rule("cloud", "10.1.0.0/16")));
    EXPECT_EQ(part[0]["state"], "some");
    EXPECT_EQ(part[1]["state"], "active");

    EXPECT_EQ(ways(kPorts, routes, kNone, read(rule("off", "any", "<disabled>yes</disabled>"))).size(), 1u);
    EXPECT_TRUE(read("<entry name=\"drop\"><action><discard/></action></entry>").empty());
}

TEST(Policies, TheXpathNamesTheSameResourceRestDoes)
{
    const auto at = [](const std::string& xpath) {
        return resourcePath({{"path", "/api/"}, {"params", {{{"name", "xpath"}, {"value", "/config/devices/entry/vsys/entry/rulebase/" + xpath}}}}});
    };
    EXPECT_EQ(at("nat/rules"), "/Policies/NatRules");
    EXPECT_EQ(at("pbf/rules"), "/Policies/PolicyBasedForwardingRules");
    EXPECT_EQ(at("nat/rules/entry/@name"), "");
    EXPECT_EQ(at("security/rules"), "/Policies/SecurityRules");
}

TEST(Security, RulesAreReadInOrderWithTheirZonesAndAction)
{
    Addresses objects{{"web", "10.1.1.5"}};
    const json rules = readSecurityRules(fromConfigXml(ok(
        "<rules>"
        "<entry name=\"lan-out\"><from><member>Trust</member></from><to><member>Untrust</member></to>"
        "<source><member>any</member></source><destination><member>any</member></destination>"
        "<application><member>any</member></application><service><member>application-default</member></service>"
        "<action>allow</action></entry>"
        "<entry name=\"to-web\"><from><member>Untrust</member></from><to><member>Trust</member></to>"
        "<source><member>any</member></source><destination><member>web</member></destination>"
        "<application><member>web-browsing</member><member>ssl</member></application><service><member>any</member></service>"
        "<action>deny</action><disabled>yes</disabled><rule-type>interzone</rule-type>"
        "<negate-source>yes</negate-source></entry>"
        "</rules>")), objects);
    ASSERT_EQ(rules.size(), 2u);
    EXPECT_EQ(rules[0]["rule_type"], "universal");
    EXPECT_FALSE(rules[0]["negate_source"].get<bool>());
    EXPECT_EQ(rules[1]["rule_type"], "interzone");
    EXPECT_TRUE(rules[1]["negate_source"].get<bool>());
    EXPECT_FALSE(rules[1]["negate_destination"].get<bool>());
    EXPECT_EQ(rules[0]["name"], "lan-out");
    EXPECT_EQ(rules[0]["from"], json::array({"Trust"}));
    EXPECT_EQ(rules[0]["to"], json::array({"Untrust"}));
    EXPECT_EQ(rules[0]["action"], "allow");
    EXPECT_FALSE(rules[0]["disabled"].get<bool>());
    EXPECT_EQ(rules[1]["destination"], json::array({"10.1.1.5"}));
    EXPECT_EQ(rules[1]["application"], json::array({"web-browsing", "ssl"}));
    EXPECT_EQ(rules[1]["action"], "deny");
    EXPECT_TRUE(rules[1]["disabled"].get<bool>());
}
