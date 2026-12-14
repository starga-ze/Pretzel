#pragma once

#include "service/credential/CredentialEvent.h"

#include <cstdint>
#include <string>

namespace pz::engined
{

class EnginedServiceManager;

class CredentialService
{
public:
    CredentialService() = default;
    ~CredentialService() = default;

    void handleEvent(EnginedServiceManager& serviceManager, const CredentialEvent& event);

    void pruneAiCredentials();

private:
    void storeState(const std::string& payloadJson);

    void storeSaseApiKey(const std::string& payloadJson);

    void storeAiCredential(const std::string& payloadJson);

    void sendState(EnginedServiceManager& serviceManager, pz::ipc::IpcDaemon requester, std::uint32_t seqNo);

    void sendAiCredential(EnginedServiceManager& serviceManager, pz::ipc::IpcDaemon requester, std::uint32_t seqNo,
                          const std::string& payloadJson);

    void storeAiModels(const std::string& payloadJson);
};

}
