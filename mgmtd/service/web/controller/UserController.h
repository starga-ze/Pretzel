#pragma once

namespace pz::http { struct HttpRequest; struct HttpResponse; }

namespace pz::mgmtd
{

class MgmtdServiceManager;

class UserController
{
public:
    void credentials(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp);

    void credentialStore(MgmtdServiceManager& sm, const pz::http::HttpRequest& req, pz::http::HttpResponse& resp);
};

}
