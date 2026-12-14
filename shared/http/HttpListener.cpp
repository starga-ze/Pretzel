#include "http/HttpListener.h"

#include "http/HttpHandler.h"
#include "http/HttpServerSession.h"
#include "http/HttpsServerSession.h"
#include "util/Logger.h"

#include <functional>

namespace pz::http
{

HttpListener::HttpListener(boost::asio::io_context& ioContext, 
                            tcp::endpoint endpoint,
                            std::shared_ptr<HttpHandler> handler, 
                            std::shared_ptr<boost::asio::ssl::context> sslContext,
                            std::string serverName) 
    : m_ioContext(ioContext), 
    m_endpoint(endpoint), 
    m_acceptor(ioContext), 
    m_handler(std::move(handler)),
    m_sslContext(std::move(sslContext)), m_serverName(std::move(serverName))
{
}

bool HttpListener::open()
{
    boost::system::error_code ec;

    m_acceptor.open(m_endpoint.protocol(), ec);
    if (ec)
    {
        LOG_ERROR("HTTP listener open failed; web endpoint unavailable (port={}, error={})", m_endpoint.port(),
                  ec.message());
        return false;
    }

    m_acceptor.set_option(boost::asio::socket_base::reuse_address(true), ec);
    if (ec)
    {
        LOG_ERROR("HTTP listener SO_REUSEADDR failed; web endpoint unavailable (port={}, error={})", m_endpoint.port(),
                  ec.message());
        return false;
    }

    m_acceptor.bind(m_endpoint, ec);
    if (ec)
    {
        LOG_ERROR("HTTP listener bind failed; web endpoint unavailable — is the port already in use? (address={}, "
                  "port={}, error={})",
                  m_endpoint.address().to_string(), m_endpoint.port(), ec.message());
        return false;
    }

    m_acceptor.listen(boost::asio::socket_base::max_listen_connections, ec);
    if (ec)
    {
        LOG_ERROR("HTTP listener listen() failed; web endpoint unavailable (port={}, error={})", m_endpoint.port(),
                  ec.message());
        return false;
    }

    if (m_sslContext)
    {
        LOG_INFO("HTTPS listener accepting connections (address={}, port={})", m_endpoint.address().to_string(),
                 m_endpoint.port());
    }
    else
    {
        LOG_INFO("HTTP listener accepting connections (address={}, port={}, tls=off)", m_endpoint.address().to_string(),
                 m_endpoint.port());
    }

    return true;
}

void HttpListener::run()
{
    doAccept();
}

void HttpListener::doAccept()
{
    m_acceptor.async_accept(
        std::bind(&HttpListener::onAccept, shared_from_this(), std::placeholders::_1, std::placeholders::_2));
}

void HttpListener::onAccept(boost::system::error_code ec, tcp::socket socket)
{
    if (!ec)
    {
        if (m_sslContext)
        {
            std::make_shared<HttpsServerSession>(std::move(socket), m_handler.get(), m_sslContext, m_serverName)->run();
        }
        else
        {
            std::make_shared<HttpServerSession>(std::move(socket), m_handler.get(), m_serverName)->run();
        }
    }
    else
    {
        LOG_DEBUG("HTTP accept failed; continuing to accept (error={})", ec.message());
    }

    doAccept();
}

}
