#include "http/HttpClient.h"

#include "http/HttpClientSession.h"

#include <exception>
#include <memory>
#include <utility>

namespace pz::http
{

void requestAsync(boost::asio::io_context& ioc, ClientRequest req, ResponseHandler onDone)
{
    try
    {
        std::make_shared<HttpClientSession>(ioc, std::move(req), onDone)->run();
    }
    catch (const std::exception& e)
    {
        ClientResponse out;
        out.error = e.what();
        if (onDone)
            onDone(std::move(out));
    }
}

ClientResponse requestSync(ClientRequest req)
{
    boost::asio::io_context ioc;

    ClientResponse out;
    out.error = "request never settled";

    requestAsync(ioc, std::move(req), [&out](ClientResponse res) { out = std::move(res); });

    ioc.run();

    return out;
}

}
