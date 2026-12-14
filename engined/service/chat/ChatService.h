#pragma once

#include <chrono>
#include <string>

namespace pz::engined
{

class EnginedServiceManager;
class ChatEvent;

class ChatService
{
public:
    void handleEvent(EnginedServiceManager& serviceManager, const ChatEvent& event);

private:
    void onTurn(const ChatEvent& event);

    void storeTurn(const std::string& payloadJson);
    void removeSession(const std::string& payloadJson);
    void patchSession(const std::string& payloadJson);

    void pruneIfDue();
    void prune();

    std::chrono::steady_clock::time_point m_lastPrune{};
};

}
