#pragma once

#include "grpc/GrpcProtocol.h"

#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace pz::mgmtd

{
struct GrpcMessage
{
    GrpcCmd cmd{GrpcCmd::Unknown};

    std::uint32_t ticket{0};

    std::string model;
    std::string systemPrompt;

    std::string message;

    std::string docset;
    std::string corpusVersion;
    bool corpusVersionSet{false};
    bool dryRun{false};

    std::string query;

    struct Turn
    {
        std::string role;
        std::string content;
    };

    std::vector<Turn> history;

    std::string sessionId;

    std::string transactionId;

    static GrpcMessage chat(std::uint32_t ticket, std::string model, std::string message,
                           std::string systemPrompt, std::vector<Turn> history = {},
                           std::string sessionId = {}, std::string transactionId = {})
    {
        GrpcMessage out;
        out.cmd = GrpcCmd::Chat;
        out.ticket = ticket;
        out.model = std::move(model);
        out.message = std::move(message);
        out.systemPrompt = std::move(systemPrompt);
        out.history = std::move(history);
        out.sessionId = std::move(sessionId);
        out.transactionId = std::move(transactionId);
        return out;
    }

    std::int64_t datasetId{0};
    std::string content;
    std::string filename;
    std::string name;
    std::string note;
    std::string uploadedBy;
    std::string category;
    std::string verdict;
    std::string language;
    std::string technique;
    std::string checkpoint;
    std::string search;
    std::int32_t offset{0};
    std::int32_t limit{0};
    std::string orderBy;
    bool descending{false};

    std::int64_t runId{0};
    std::int32_t seq{0};
    std::int32_t workers{0};
    std::string cause;

    static GrpcMessage benchtestRun(std::uint32_t ticket, std::int64_t datasetId,
                                    std::string category, std::string verdict,
                                    std::string language, std::string technique,
                                    std::string search, std::int32_t workers, std::string label,
                                    std::string note)
    {
        GrpcMessage out;
        out.cmd = GrpcCmd::BenchtestRun;
        out.ticket = ticket;
        out.datasetId = datasetId;
        out.category = std::move(category);
        out.verdict = std::move(verdict);
        out.language = std::move(language);
        out.technique = std::move(technique);
        out.search = std::move(search);
        out.workers = workers;
        out.name = std::move(label);
        out.note = std::move(note);
        return out;
    }

    static GrpcMessage benchtestRunRead(GrpcCmd cmd, std::uint32_t ticket, std::int64_t runId,
                                        std::int64_t datasetId = 0, std::string cause = {},
                                        std::int32_t seq = 0, std::int32_t offset = 0,
                                        std::int32_t limit = 0)
    {
        GrpcMessage out;
        out.cmd = cmd;
        out.ticket = ticket;
        out.runId = runId;
        out.datasetId = datasetId;
        out.cause = std::move(cause);
        out.seq = seq;
        out.offset = offset;
        out.limit = limit;
        return out;
    }

    static GrpcMessage benchtestUpload(std::uint32_t ticket, std::string content,
                                       std::string filename, std::string name,
                                       std::string note, std::string uploadedBy)
    {
        GrpcMessage out;
        out.cmd = GrpcCmd::BenchtestUpload;
        out.ticket = ticket;
        out.content = std::move(content);
        out.filename = std::move(filename);
        out.name = std::move(name);
        out.note = std::move(note);
        out.uploadedBy = std::move(uploadedBy);
        return out;
    }

    static GrpcMessage benchtest(GrpcCmd cmd, std::uint32_t ticket, std::int64_t datasetId = 0,
                                 std::string search = {})
    {
        GrpcMessage out;
        out.cmd = cmd;
        out.ticket = ticket;
        out.datasetId = datasetId;
        out.search = std::move(search);
        return out;
    }

    static GrpcMessage benchtestRows(std::uint32_t ticket, std::int64_t datasetId,
                                     std::string category, std::string verdict,
                                     std::string language, std::string technique,
                                     std::string checkpoint,
                                     std::string search, std::int32_t offset, std::int32_t limit,
                                     std::string orderBy, bool descending)
    {
        GrpcMessage out;
        out.cmd = GrpcCmd::BenchtestRows;
        out.ticket = ticket;
        out.datasetId = datasetId;
        out.category = std::move(category);
        out.verdict = std::move(verdict);
        out.language = std::move(language);
        out.technique = std::move(technique);
        out.checkpoint = std::move(checkpoint);
        out.search = std::move(search);
        out.offset = offset;
        out.limit = limit;
        out.orderBy = std::move(orderBy);
        out.descending = descending;
        return out;
    }

    static GrpcMessage models(std::uint32_t ticket)
    {
        GrpcMessage out;
        out.cmd = GrpcCmd::ListModels;
        out.ticket = ticket;
        return out;
    }

    std::string configJson;

    static GrpcMessage applyConfig(std::string configJson)
    {
        GrpcMessage out;
        out.cmd = GrpcCmd::ApplyConfig;
        out.configJson = std::move(configJson);
        return out;
    }

    static GrpcMessage corpus(GrpcCmd cmd, std::uint32_t ticket, std::string scope = {},
                              std::string docset = {}, std::string query = {})
    {
        GrpcMessage out;
        out.cmd = cmd;
        out.ticket = ticket;
        out.message = std::move(scope);
        out.docset = std::move(docset);
        out.query = std::move(query);
        return out;
    }

    static GrpcMessage corpusExceptions(std::uint32_t ticket, std::int64_t runId,
                                        std::string reason, std::int32_t offset, std::int32_t limit)
    {
        GrpcMessage out;
        out.cmd = GrpcCmd::CorpusExceptions;
        out.ticket = ticket;
        out.runId = runId;
        out.query = std::move(reason);
        out.offset = offset;
        out.limit = limit;
        return out;
    }
};

}
