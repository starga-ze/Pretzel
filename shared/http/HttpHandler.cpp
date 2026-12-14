#include "http/HttpHandler.h"

#include "http/HttpServerSessionBase.h"
#include "router/RxRouter.h"
#include "util/Logger.h"

#include <utility>

namespace pz::http
{

void HttpHandler::setRxRouter(pz::router::RxRouter* rxRouter)
{
    m_rxRouter = rxRouter;
}

SessionId HttpHandler::addSession(std::shared_ptr<HttpServerSessionBase> session)
{
    const SessionId id = ++m_nextId;
    session->setId(id);
    m_sessions.emplace(id, std::move(session));
    return id;
}

void HttpHandler::removeSession(SessionId id)
{
    m_sessions.erase(id);
}

void HttpHandler::ingress(HttpRequest request, SessionId id)
{
    if (!m_rxRouter)
    {
        LOG_ERROR("HTTP request rejected with 503: rx router is not wired (session_id={})", id);
        egress(HttpResponse{503, "application/json; charset=utf-8", R"({"error":"unavailable"})"}, id);
        return;
    }

    m_rxRouter->handleHttpMessage(std::move(request), id);
}

void HttpHandler::egress(HttpResponse response, SessionId id)
{
    auto it = m_sessions.find(id);
    if (it == m_sessions.end())
    {
        LOG_TRACE("HTTP response dropped: session already closed (session_id={})", id);
        return;
    }

    std::shared_ptr<HttpServerSessionBase> session = it->second;
    session->send(std::move(response));
}

}
