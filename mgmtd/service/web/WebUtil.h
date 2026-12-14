#pragma once

#include "http/HttpMessage.h"
#include "http/UrlEncode.h"

#include <nlohmann/json.hpp>

#include <sstream>
#include <string>
#include <utility>

namespace pz::mgmtd
{
inline std::string queryParam(const std::string& target, const std::string& key)
{
    const auto q = target.find('?');
    if (q == std::string::npos)
        return {};

    std::istringstream ss(target.substr(q + 1));
    std::string token;
    while (std::getline(ss, token, '&'))
    {
        const auto eq = token.find('=');
        if (eq != std::string::npos && token.substr(0, eq) == key)
            return pz::http::urlDecode(token.substr(eq + 1));
    }
    return {};
}

inline void fill(pz::http::HttpResponse& r, int status, std::string body,
                 std::string contentType = "application/json; charset=utf-8")
{
    r.status = status;
    r.contentType = std::move(contentType);
    r.body = std::move(body);
}

inline bool parseBody(const pz::http::HttpRequest& req, pz::http::HttpResponse& resp, nlohmann::json& out)
{
    out = nlohmann::json::parse(req.body, nullptr, false);
    if (out.is_discarded())
    {
        fill(resp, 400, R"({"error":"invalid JSON body"})");
        return false;
    }
    if (!out.is_object())
    {
        fill(resp, 400, R"({"error":"request body must be a JSON object"})");
        return false;
    }
    return true;
}

inline std::string sessionCookie(const pz::http::HttpRequest& req)
{
    const std::string& cookies = req.cookie;
    if (cookies.empty())
        return {};

    const std::string key = "session=";
    auto pos = cookies.find(key);
    while (pos != std::string::npos)
    {
        if (pos == 0 || cookies[pos - 1] == ' ' || cookies[pos - 1] == ';')
            break;
        pos = cookies.find(key, pos + 1);
    }
    if (pos == std::string::npos)
        return {};

    auto end = cookies.find(';', pos);
    if (end == std::string::npos)
        end = cookies.size();

    return cookies.substr(pos + key.size(), end - (pos + key.size()));
}

}
