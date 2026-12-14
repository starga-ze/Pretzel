#include "grpc/GrpcClientHandler.h"

#include "grpc/GrpcClient.h"

#include "util/Logger.h"

#include <nlohmann/json.hpp>

#include <atomic>
#include <condition_variable>
#include <deque>
#include <mutex>
#include <string>
#include <thread>
#include <tuple>
#include <utility>
#include <vector>

namespace pz::mgmtd
{

namespace
{
constexpr int kStateIdle = 0;
constexpr int kStateConnecting = 1;
constexpr int kStateReady = 2;
constexpr int kStateTransientFailure = 3;

const char* stateName(int s)
{
    switch (s)
    {
    case 0: return "IDLE";
    case 1: return "CONNECTING";
    case 2: return "READY";
    case 3: return "TRANSIENT_FAILURE";
    case 4: return "SHUTDOWN";
    default: return "UNKNOWN";
    }
}

std::string jsonEscape(const std::string& raw)
{
    std::string escaped;
    escaped.reserve(raw.size());
    for (char c : raw)
    {
        if (c == '"' || c == '\\')
            escaped += '\\';
        if (c == '\n' || c == '\r' || c == '\t')
            escaped += ' ';
        else
            escaped += c;
    }
    return escaped;
}

std::string unreachableDoc(GrpcCmd cmd, const std::string& reason)
{
    const std::string escaped = jsonEscape(reason);
    if (cmd == GrpcCmd::Chat)
        return R"({"ok":false,"code":"UNREACHABLE","error":")" + escaped + R"("})";
    if (cmd == GrpcCmd::CorpusRefresh)
        return R"({"stage":"failed","final":true,"error":")" + escaped + R"("})";
    return R"({"error":")" + escaped + R"("})";
}

constexpr std::size_t kDeltaBatchChars = 24;

}

struct GrpcClientHandler::Impl
{
    explicit Impl(std::string t) : target(t), client(std::move(t)) {}

    std::string target;
    GrpcClient client;

    struct TaskQueue
    {
        std::mutex mutex;
        std::condition_variable cv;
        std::deque<GrpcMessage> items;
        std::atomic<bool> stopping{false};

        void push(GrpcMessage m)
        {
            {
                std::lock_guard<std::mutex> lock(mutex);
                items.push_back(std::move(m));
            }
            cv.notify_one();
        }

        bool pop(GrpcMessage& out)
        {
            std::unique_lock<std::mutex> lock(mutex);
            cv.wait(lock, [this] { return stopping.load() || !items.empty(); });
            if (stopping.load() && items.empty())
                return false;
            out = std::move(items.front());
            items.pop_front();
            return true;
        }
    } tasks;

    struct ResultQueue
    {
        std::mutex mutex;
        std::deque<std::tuple<GrpcCmd, std::uint32_t, std::string>> items;

        void push(GrpcCmd cmd, std::uint32_t ticket, std::string json)
        {
            std::lock_guard<std::mutex> lock(mutex);
            items.emplace_back(cmd, ticket, std::move(json));
        }

        bool empty()
        {
            std::lock_guard<std::mutex> lock(mutex);
            return items.empty();
        }

        std::deque<std::tuple<GrpcCmd, std::uint32_t, std::string>> take()
        {
            std::deque<std::tuple<GrpcCmd, std::uint32_t, std::string>> out;
            std::lock_guard<std::mutex> lock(mutex);
            out.swap(items);
            return out;
        }
    } done;

    ResultSink sink;

    ReconnectSink reconnectSink;
    std::atomic<bool> reconnected{false};

    std::vector<std::thread> workers;
    std::thread monitor;
    std::thread streamThread;
    std::atomic<bool> streaming{false};

    std::string m_deltaBatch;

    void report(GrpcCmd cmd, std::uint32_t ticket, std::string json)
    {
        done.push(cmd, ticket, std::move(json));
    }

    void flushDeltas(std::uint32_t ticket, bool force)
    {
        if (m_deltaBatch.empty() || (!force && m_deltaBatch.size() < kDeltaBatchChars))
            return;

        report(GrpcCmd::Chat, ticket, nlohmann::json{{"partial", true}, {"text", m_deltaBatch}}.dump());
        m_deltaBatch.clear();
    }

    std::string runChat(const GrpcMessage& task, std::string& error)
    {
        m_deltaBatch.clear();

        const std::uint32_t ticket = task.ticket;
        auto onDelta = [this, ticket](const std::string& delta)
        {
            m_deltaBatch += delta;
            flushDeltas(ticket, false);
        };

        auto outcome = client.chat(task.model, task.message, task.systemPrompt, task.history,
                                   task.sessionId, task.transactionId, onDelta);
        flushDeltas(task.ticket, true);
        error = std::move(outcome.error);
        return std::move(outcome.resultJson);
    }

    std::string runBenchtestExport(const GrpcMessage& task, std::string& error)
    {
        auto out = client.benchtestExport(task.datasetId);
        error = out.error;
        return nlohmann::json{{"filename", out.filename},
                              {"content", out.content},
                              {"error", out.error}}.dump();
    }

    std::string invoke(const GrpcMessage& task, std::string& error)
    {
        switch (task.cmd)
        {
        case GrpcCmd::Chat:
            return runChat(task, error);
        case GrpcCmd::BenchtestExport:
            return runBenchtestExport(task, error);

        case GrpcCmd::ListModels:
            return client.listModels(error);
        case GrpcCmd::ApplyConfig:
            return client.applyConfig(task.configJson, error);
        case GrpcCmd::CorpusStatus:
            return client.corpusStatus(error);
        case GrpcCmd::CorpusDocuments:
            return client.corpusDocuments(task.message, task.docset, task.query, task.corpusVersion, task.corpusVersionSet, task.offset, task.limit, error);

        case GrpcCmd::CorpusExceptions:
            return client.corpusExceptions(task.runId, task.query, task.offset, task.limit, error);

        case GrpcCmd::BenchtestDatasets:
            return client.benchtestDatasets(task.search, error);
        case GrpcCmd::BenchtestSummary:
            return client.benchtestSummary(task.datasetId, error);
        case GrpcCmd::BenchtestRows:
            return client.benchtestRows(task.datasetId, task.category, task.verdict, task.language,
                                        task.technique, task.checkpoint, task.search, task.offset,
                                        task.limit, task.orderBy, task.descending, error);
        case GrpcCmd::BenchtestUpload:
            return client.benchtestUpload(task.content, task.filename, task.name, task.note,
                                          task.uploadedBy, error);
        case GrpcCmd::BenchtestDelete:
            return client.benchtestDelete(task.datasetId, error);
        case GrpcCmd::BenchtestRunList:
            return client.benchtestRuns(task.datasetId, task.limit, error);
        case GrpcCmd::BenchtestRunInfo:
            return client.benchtestRunInfo(task.runId, task.category, task.verdict, task.language,
                                           task.technique, task.checkpoint, task.search, error);
        case GrpcCmd::BenchtestCases:
            return client.benchtestCases(task.runId, task.cause, task.category, task.verdict,
                                         task.language, task.technique, task.checkpoint,
                                         task.search, task.orderBy, task.descending, task.offset,
                                         task.limit, error);
        case GrpcCmd::BenchtestCase:
            return client.benchtestCase(task.runId, task.seq, error);

        default:
            error = "unroutable command";
            return {};
        }
    }

    void runUnary(const GrpcMessage& task)
    {
        std::string error;
        std::string json = invoke(task, error);

        if (json.empty())
        {
            LOG_WARN("pretzel-ai unreachable; request answered with an error (rpc={}, ticket={}, error={})",
                     grpcCmdToStr(task.cmd), task.ticket, error.empty() ? "no result" : error);
            json = unreachableDoc(task.cmd,
                                  error.empty() ? "pretzel-ai returned no result" : error);
        }
        else if (!error.empty())
        {
            LOG_WARN("pretzel-ai refused the request (rpc={}, ticket={}, error={})", grpcCmdToStr(task.cmd),
                     task.ticket, error);
        }
        else
        {
            LOG_TRACE("pretzel-ai answered (rpc={}, ticket={}, bytes={})", grpcCmdToStr(task.cmd), task.ticket,
                      json.size());
        }

        report(task.cmd, task.ticket, std::move(json));
    }

    void runStreamGuarded(GrpcMessage task)
    {
        const GrpcCmd cmd = task.cmd;
        const std::uint32_t ticket = task.ticket;
        try
        {
            runStream(std::move(task));
        }
        catch (const std::exception& ex)
        {
            LOG_ERROR("pretzel-ai stream aborted by exception; run reported as failed (ticket={}, error={})", ticket,
                      ex.what());
            report(cmd, ticket, unreachableDoc(cmd, ex.what()));
        }
        catch (...)
        {
            LOG_ERROR("pretzel-ai stream aborted by non-standard exception; run reported as failed (ticket={})",
                      ticket);
            report(cmd, ticket, unreachableDoc(cmd, "an unknown error"));
        }
    }

    void reportStreamProgress(const GrpcMessage& task, const char* what, bool& sawFinal, const std::string& json)
    {
        const auto finalKey = json.find("\"final\"");
        if (finalKey != std::string::npos && json.find("true", finalKey) != std::string::npos)
            sawFinal = true;

        LOG_TRACE("pretzel-ai {} progress: {}", what, json.substr(0, 160));
        report(task.cmd, task.ticket, json);
    }

    void runStream(GrpcMessage task)
    {
        struct ClearStreaming
        {
            std::atomic<bool>& flag;
            ~ClearStreaming() { flag.store(false); }
        } clearStreaming{streaming};

        std::string error;
        bool sawFinal = false;
        const char* what = task.cmd == GrpcCmd::BenchtestRun ? "benchtest run" : "tech-doc refresh";

        auto onProgress = [this, &task, &sawFinal, what](const std::string& json)
        { reportStreamProgress(task, what, sawFinal, json); };

        if (task.cmd == GrpcCmd::BenchtestRun)
            client.benchtestRun(task.datasetId, task.category, task.verdict, task.language,
                                task.technique, task.search, task.workers, task.name,
                                task.note, onProgress, error);
        else
            client.refreshCorpus(task.message, task.dryRun, onProgress, error);

        if (!sawFinal)
        {
            const bool cancelled = error.find("CANCELLED") != std::string::npos
                                   || error.find("Cancelled") != std::string::npos;
            if (cancelled)
            {
                LOG_INFO("pretzel-ai {} cancelled by operator (ticket={})", what, task.ticket);
                report(task.cmd, task.ticket,
                       R"({"stage":"cancelled","final":true})");
            }
            else
            {
                LOG_WARN("pretzel-ai {} ended without a final result; reported as failed (ticket={}, error={})", what,
                         task.ticket, error.empty() ? "stream closed" : error);
                report(task.cmd, task.ticket,
                       unreachableDoc(task.cmd,
                                      error.empty() ? "the stream closed" : error));
            }
        }
        else
        {
            LOG_INFO("pretzel-ai {} completed (ticket={})", what, task.ticket);
        }
    }

    void run()
    {
        GrpcMessage task;
        while (tasks.pop(task))
        {
            try
            {
                runUnary(task);
            }
            catch (const std::exception& ex)
            {
                LOG_ERROR("pretzel-ai call aborted by exception; request answered with an error (rpc={}, ticket={}, "
                          "error={})",
                          grpcCmdToStr(task.cmd), task.ticket, ex.what());
                report(task.cmd, task.ticket, unreachableDoc(task.cmd, ex.what()));
            }
            catch (...)
            {
                LOG_ERROR("pretzel-ai call aborted by non-standard exception (rpc={}, ticket={})",
                          grpcCmdToStr(task.cmd), task.ticket);
                report(task.cmd, task.ticket, unreachableDoc(task.cmd, "an unknown error"));
            }
        }
    }

    void monitorLoop()
    {
        int last = client.connectivityState( true);
        LOG_INFO("pretzel-ai gRPC channel monitor started (target={}, state={})", target, stateName(last));

        bool sawReady = (last == kStateReady);
        bool lostReported = false;
        while (!tasks.stopping.load())
        {
            client.waitForStateChange(last, 1000);
            if (tasks.stopping.load())
                break;

            const int now = client.connectivityState( true);
            if (now == last)
                continue;

            if (now == kStateReady && (!sawReady || lostReported))
            {
                LOG_INFO("pretzel-ai gRPC channel connected (target={}, previous={})", target, stateName(last));
                lostReported = false;
            }
            else if (last == kStateReady && now != kStateIdle)
            {
                LOG_WARN("pretzel-ai gRPC channel lost; assistant requests fail until it reconnects (target={}, "
                         "state={})",
                         target, stateName(now));
                lostReported = true;
            }
            else
            {
                LOG_DEBUG("pretzel-ai gRPC channel state {} -> {}", stateName(last), stateName(now));
            }

            if (now == kStateReady)
            {
                if (sawReady)
                    reconnected.store(true);
                sawReady = true;
            }

            last = now;
        }
    }
};

GrpcClientHandler::GrpcClientHandler(std::string target, std::size_t workers)
    : m_impl(std::make_unique<Impl>(std::move(target)))
{
    if (workers == 0)
        workers = 1;
    m_impl->workers.reserve(workers);
    for (std::size_t i = 0; i < workers; ++i)
        m_impl->workers.emplace_back([this] { m_impl->run(); });

    m_impl->monitor = std::thread(
        [this]
        {
            try
            {
                m_impl->monitorLoop();
            }
            catch (const std::exception& ex)
            {
                LOG_ERROR("pretzel-ai channel monitor stopped; reconnect-triggered config pushes are disabled until "
                          "mgmtd restarts (error={})",
                          ex.what());
            }
            catch (...)
            {
                LOG_ERROR("pretzel-ai channel monitor stopped on a non-standard exception; reconnect-triggered config "
                          "pushes are disabled until mgmtd restarts");
            }
        });
}

GrpcClientHandler::~GrpcClientHandler()
{
    m_impl->tasks.stopping.store(true);
    m_impl->tasks.cv.notify_all();

    for (auto& t : m_impl->workers)
        if (t.joinable())
            t.join();
    if (m_impl->monitor.joinable())
        m_impl->monitor.join();
    if (m_impl->streamThread.joinable())
        m_impl->streamThread.join();
}

void GrpcClientHandler::setResultSink(ResultSink sink)
{
    m_impl->sink = std::move(sink);
}

void GrpcClientHandler::setReconnectSink(ReconnectSink sink)
{
    m_impl->reconnectSink = std::move(sink);
}

void GrpcClientHandler::egress(GrpcMessage message)
{
    if (message.cmd == GrpcCmd::CorpusCancel)
    {
        LOG_INFO("Tech-doc refresh cancellation sent to pretzel-ai");
        m_impl->client.cancelRefresh();
        return;
    }
    if (message.cmd == GrpcCmd::BenchtestCancel)
    {
        LOG_INFO("Benchtest run cancellation sent to pretzel-ai");
        m_impl->client.cancelBenchtestRun();
        return;
    }

    if (grpcCmdStreams(message.cmd))
    {
        bool expected = false;
        if (!m_impl->streaming.compare_exchange_strong(expected, true))
        {
            LOG_DEBUG("pretzel-ai request refused locally: one is already running (rpc={})", grpcCmdToStr(message.cmd));
            m_impl->report(message.cmd, message.ticket,
                           unreachableDoc(message.cmd, "a refresh is already running"));
            return;
        }
        if (m_impl->streamThread.joinable())
            m_impl->streamThread.join();
        m_impl->streamThread = std::thread(&Impl::runStreamGuarded, m_impl.get(), std::move(message));
        return;
    }

    m_impl->tasks.push(std::move(message));
}

void GrpcClientHandler::poll()
{
    if (m_impl->reconnected.exchange(false) && m_impl->reconnectSink)
        m_impl->reconnectSink();

    if (m_impl->done.empty())
        return;
    drain();
}

void GrpcClientHandler::drain()
{
    auto ready = m_impl->done.take();
    if (ready.empty() || !m_impl->sink)
        return;
    for (auto& [cmd, ticket, json] : ready)
        m_impl->sink(cmd, ticket, std::move(json));
}


}
