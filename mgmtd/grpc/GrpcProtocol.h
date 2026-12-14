#pragma once

#include <cstdint>

namespace pz::mgmtd
{
enum class GrpcCmd : std::uint16_t
{
    Unknown = 0,

    Chat = 1,
    ListModels = 19,
    ApplyConfig = 20,

    CorpusStatus = 3,
    CorpusRefresh = 4,
    CorpusCancel = 5,
    CorpusDocuments = 6,
    CorpusExceptions = 21,

    BenchtestDatasets = 7,
    BenchtestUpload   = 8,
    BenchtestDelete   = 9,
    BenchtestSummary  = 10,
    BenchtestRows     = 11,
    BenchtestExport   = 12,

    BenchtestRun      = 13,
    BenchtestRunList  = 14,
    BenchtestRunInfo  = 15,
    BenchtestCases    = 16,
    BenchtestCase     = 17,
    BenchtestCancel   = 18,
};

const char* grpcCmdToStr(GrpcCmd cmd) noexcept;

bool grpcCmdStreams(GrpcCmd cmd) noexcept;

}
