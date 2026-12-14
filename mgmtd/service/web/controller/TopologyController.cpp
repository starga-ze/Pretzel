#include "service/web/controller/TopologyController.h"

#include "service/MgmtdServiceManager.h"
#include "service/web/WebUtil.h"

#include "router/MgmtdTxRouter.h"

#include "http/HttpMessage.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <chrono>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace pz::mgmtd
{

using json = nlohmann::json;

void TopologyController::siteTopology(MgmtdServiceManager& sm, const pz::http::HttpRequest& req,
                                    pz::http::HttpResponse& resp)
{
    const std::string siteOid = queryParam(req.target, "site");

    constexpr auto kFreshFor = std::chrono::seconds(50);
    const bool haveFresh = sm.topologyFresh(siteOid, kFreshFor);

    if (!haveFresh && !sm.topologyRequested(siteOid))
    {
        json ask;
        ask["site"] = siteOid;
        const std::string body = ask.dump();

        auto msg = std::make_unique<pz::ipc::IpcMessage>();
        msg->setSrc(pz::ipc::IpcDaemon::Mgmtd);
        msg->setDst(pz::ipc::IpcDaemon::Topologyd);
        msg->setCmd(pz::ipc::IpcCmd::TopologyRequest);
        msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
        msg->setPayload(std::vector<std::uint8_t>(body.begin(), body.end()));

        sm.txRouter().handleIpcMessage(std::move(msg));
        sm.markTopologyRequested(siteOid);
    }

    if (const std::string* model = sm.topology(siteOid))
    {
        std::string out = *model;
        const auto brace = out.find('{');
        if (brace != std::string::npos)
            out.insert(brace + 1, haveFresh ? "\"pending\":false," : "\"pending\":true,");
        return fill(resp, 200, out);
    }

    json out;
    out["site"] = siteOid;
    out["pending"] = true;
    out["sites"] = json::array();
    out["sase"] = {{"tenants", json::array()}};
    out["ngfw"] = {{"devices", json::array()}};
    out["sources"] = json::object();
    fill(resp, 200, out.dump());
}

void TopologyController::onTopologyResponse(MgmtdServiceManager& sm, const pz::ipc::IpcMessage& msg)
{
    const auto& pl = msg.getPayload();
    if (pl.empty())
    {
        LOG_WARN("Topology response from topologyd dropped: message carries no payload");
        return;
    }

    std::string body(pl.begin(), pl.end());

    std::string site;
    try
    {
        site = json::parse(body).value("site", std::string());
    }
    catch (const std::exception& e)
    {
        LOG_WARN("Topology response from topologyd dropped: payload is not valid JSON (error={})", e.what());
        return;
    }

    LOG_TRACE("Topology model cached (site={}, bytes={})", site.empty() ? "all" : site, body.size());
    sm.setTopology(site, std::move(body));
}

}
