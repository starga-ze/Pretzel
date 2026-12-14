#pragma once

#include "http/HttpMessage.h"

#include <string>

namespace pz::apid
{
std::string bearerToken(const std::string& authorization);

void routeIngest(const pz::http::HttpRequest& req, const std::string& ingestToken, pz::http::HttpResponse& resp);

}
