#pragma once

#include "grpc/GrpcMessage.h"
#include "grpc/GrpcProtocol.h"

#include <cstdint>
#include <functional>
#include <memory>
#include <string>

namespace pz::mgmtd
{
class GrpcClientHandler
{
public:
    using ResultSink = std::function<void(GrpcCmd cmd, std::uint32_t ticket, std::string json)>;

    explicit GrpcClientHandler(std::string target, std::size_t workers = 4);
    ~GrpcClientHandler();

    GrpcClientHandler(const GrpcClientHandler&) = delete;
    GrpcClientHandler& operator=(const GrpcClientHandler&) = delete;

    void setResultSink(ResultSink sink);

    using ReconnectSink = std::function<void()>;
    void setReconnectSink(ReconnectSink sink);

    void egress(GrpcMessage message);

    void poll();

private:
    void drain();

    struct Impl;
    std::unique_ptr<Impl> m_impl;
};

}
