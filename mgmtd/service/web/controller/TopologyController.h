#pragma once

#include "http/HttpMessage.h"

#include <string>

namespace pz::ipc
{
class IpcMessage;
}

namespace pz::mgmtd
{

class MgmtdServiceManager;

class TopologyController
{
public:
    void siteTopology(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp);

    void onTopologyResponse(MgmtdServiceManager& sm, const pz::ipc::IpcMessage& msg);
};

}
