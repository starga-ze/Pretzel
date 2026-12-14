#pragma once

#include <boost/asio/io_context.hpp>

#include <chrono>
#include <cstdint>
#include <functional>
#include <string>
#include <utility>
#include <vector>

namespace pz::http
{
struct ClientRequest
{
    std::string host;
    std::uint16_t port{443};
    std::string method{"GET"};
    std::string target{"/"};
    std::vector<std::pair<std::string, std::string>> headers;
    std::string body;

    std::string expectedFingerprint;
    bool verifyCa{false};

    std::chrono::milliseconds timeout{std::chrono::seconds(8)};
};

struct ClientResponse
{
    bool tlsOk{false};
    bool pinMatched{false};
    bool requestSent{false};
    int status{0};
    std::string body;
    std::string error;
    std::string fingerprint;
    std::string certSubject;
};

using ResponseHandler = std::function<void(ClientResponse)>;

void requestAsync(boost::asio::io_context& ioc, ClientRequest req, ResponseHandler onDone);

ClientResponse requestSync(ClientRequest req);

}
