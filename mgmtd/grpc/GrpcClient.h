#pragma once

#include "grpc/GrpcMessage.h"

#include <cstdint>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace pz::mgmtd
{
class GrpcClient
{
public:
    explicit GrpcClient(const std::string& target);
    ~GrpcClient();

    GrpcClient(const GrpcClient&) = delete;
    GrpcClient& operator=(const GrpcClient&) = delete;

    struct Outcome
    {
        std::string error;
        std::string resultJson;
    };

    Outcome chat(const std::string& model,
                 const std::string& message,
                 const std::string& systemPrompt,
                 const std::vector<GrpcMessage::Turn>& history,
                 const std::string& sessionId,
                 const std::string& transactionId,
                 const std::function<void(const std::string&)>& on_delta);

    std::string applyConfig(const std::string& configJson, std::string& error);

    std::string listModels(std::string& error);

    std::string corpusStatus(std::string& error);

    std::string corpusDocuments(const std::string& product, const std::string& docset,
                                const std::string& query, const std::string& version, bool filterVersion,
                                std::int32_t offset, std::int32_t limit, std::string& error);

    std::string corpusExceptions(std::int64_t runId, const std::string& reason,
                                 std::int32_t offset, std::int32_t limit, std::string& error);

    void refreshCorpus(const std::string& scope, bool dryRun,
                       const std::function<void(const std::string&)>& on_progress,
                       std::string& error);

    std::string benchtestDatasets(const std::string& search, std::string& error);
    std::string benchtestSummary(std::int64_t datasetId, std::string& error);
    std::string benchtestRows(std::int64_t datasetId, const std::string& category,
                              const std::string& verdict, const std::string& language,
                              const std::string& technique, const std::string& checkpoint,
                              const std::string& search,
                              std::int32_t offset, std::int32_t limit,
                              const std::string& orderBy, bool descending, std::string& error);
    std::string benchtestUpload(const std::string& content, const std::string& filename,
                                const std::string& name, const std::string& note,
                                const std::string& uploadedBy, std::string& error);
    std::string benchtestDelete(std::int64_t datasetId, std::string& error);

    struct Export
    {
        std::string content;
        std::string filename;
        std::string error;
    };
    Export benchtestExport(std::int64_t datasetId);

    void benchtestRun(std::int64_t datasetId, const std::string& category,
                      const std::string& verdict, const std::string& language,
                      const std::string& technique, const std::string& search,
                      std::int32_t workers, const std::string& label, const std::string& note,
                      const std::function<void(const std::string&)>& on_progress,
                      std::string& error);
    void cancelBenchtestRun();

    std::string benchtestRuns(std::int64_t datasetId, std::int32_t limit, std::string& error);
    std::string benchtestRunInfo(std::int64_t runId, const std::string& category,
                                 const std::string& verdict, const std::string& language,
                                 const std::string& technique, const std::string& checkpoint,
                                 const std::string& search,
                                 std::string& error);
    std::string benchtestCases(std::int64_t runId, const std::string& cause,
                               const std::string& category, const std::string& verdict,
                               const std::string& language, const std::string& technique,
                               const std::string& checkpoint,
                               const std::string& search, const std::string& orderBy,
                               bool descending,
                               std::int32_t offset, std::int32_t limit, std::string& error);
    std::string benchtestCase(std::int64_t runId, std::int32_t seq, std::string& error);

    void cancelRefresh();

    int connectivityState(bool tryToConnect);
    bool waitForStateChange(int lastState, int timeoutMs);

private:
    struct Impl;
    std::unique_ptr<Impl> m_impl;
};

}
