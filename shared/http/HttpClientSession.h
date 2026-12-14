#pragma once

#include "http/HttpClient.h"

#include <boost/asio/io_context.hpp>
#include <boost/asio/ip/tcp.hpp>
#include <boost/asio/ssl.hpp>
#include <boost/beast/core.hpp>
#include <boost/beast/http.hpp>
#include <boost/beast/ssl.hpp>

#include <memory>
#include <string>

namespace pz::http
{

namespace beast = boost::beast;
namespace net = boost::asio;
namespace ssl = net::ssl;
using tcp = net::ip::tcp;

class HttpClientSession : public std::enable_shared_from_this<HttpClientSession>
{
public:
    HttpClientSession(net::io_context& ioc, ClientRequest req, ResponseHandler onDone);

    void run();

private:
    void start();

    void arm();

    void fail(beast::error_code ec);

    void finish();

    void onResolve(beast::error_code ec, tcp::resolver::results_type results);
    void onConnect(beast::error_code ec, const tcp::endpoint& endpoint);
    void onHandshake(beast::error_code ec);
    void onWrite(beast::error_code ec, std::size_t bytesTransferred);
    void onRead(beast::error_code ec, std::size_t bytesTransferred);

    ClientRequest m_req;
    ResponseHandler m_onDone;

    ssl::context m_sslCtx;
    tcp::resolver m_resolver;
    beast::ssl_stream<beast::tcp_stream> m_stream;

    beast::flat_buffer m_buffer;
    beast::http::request<beast::http::string_body> m_httpReq;
    beast::http::response<beast::http::string_body> m_httpRes;

    ClientResponse m_out;
    std::string m_stage{"init"};
    bool m_done{false};
};

}
