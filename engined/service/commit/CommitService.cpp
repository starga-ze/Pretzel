#include "service/commit/CommitService.h"

#include "service/EnginedServiceManager.h"
#include "service/commit/CommitAction.h"
#include "service/commit/CommitEvent.h"
#include "service/credential/CredentialService.h"

#include "action/EnginedActionFactory.h"
#include "config/Config.h"
#include "ipc/IpcMessage.h"
#include "ipc/IpcProtocol.h"
#include "util/Logger.h"

#include <nlohmann/json.hpp>

namespace pz::engined
{

using json = nlohmann::json;

const char* CommitService::statusStr(TaskStatus s)
{
    switch (s)
    {
    case TaskStatus::Pending:
        return "pending";
    case TaskStatus::Running:
        return "running";
    case TaskStatus::Done:
        return "done";
    case TaskStatus::Failed:
        return "failed";
    }
    return "unknown";
}

void CommitService::sendQueueStatus(EnginedServiceManager& serviceManager) const
{
    json arr = json::array();
    for (const auto& t : m_queue)
    {
        arr.push_back({{"id", t.id}, {"status", statusStr(t.status)}});
    }

    const std::string payload = arr.dump();

    auto msg = std::make_unique<pz::ipc::IpcMessage>();
    msg->setSrc(pz::ipc::IpcDaemon::Engined);
    msg->setDst(pz::ipc::IpcDaemon::Mgmtd);
    msg->setCmd(pz::ipc::IpcCmd::SettingsCommitStatus);
    msg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Response));
    msg->setPayload(std::vector<uint8_t>(payload.begin(), payload.end()));

    serviceManager.txRouter().handleIpcMessage(std::move(msg));
    LOG_DEBUG("Commit queue status sent to mgmtd (tasks={})", m_queue.size());
}

void CommitService::startNext(EnginedServiceManager& serviceManager)
{
    for (auto& t : m_queue)
    {
        if (t.status != TaskStatus::Pending)
            continue;

        t.status = TaskStatus::Running;
        sendQueueStatus(serviceManager);

        auto action = serviceManager.actionFactory()->create(EnginedActionDomain::Commit,
                static_cast<std::uint32_t>(CommitActionType::ApplyCommit));
        serviceManager.postAction(std::move(action));
        return;
    }
}

void CommitService::handleEvent(EnginedServiceManager& serviceManager, const CommitEvent& event)
{
    switch (event.type())
    {
    case CommitEventType::ReceiveSettingsCommit:
    {
        const pz::ipc::IpcMessage* msg = event.message();
        if (!msg || msg->getPayload().empty())
        {
            LOG_WARN("Commit request rejected: payload is empty");
            return;
        }

        Task task;
        task.id = m_nextId++;
        task.payload = msg->getPayload();
        task.status = TaskStatus::Pending;
        m_queue.push_back(std::move(task));

        LOG_DEBUG("Commit queued (task_id={}, queue_depth={})", m_queue.back().id, m_queue.size());
        sendQueueStatus(serviceManager);

        bool anyRunning = false;
        for (const Task& task : m_queue)
        {
            if (task.status == TaskStatus::Running)
            {
                anyRunning = true;
                break;
            }
        }

        if (!anyRunning)
            startNext(serviceManager);

        break;
    }

    case CommitEventType::ReloadComplete:
    {
        for (auto& t : m_queue)
        {
            if (t.status == TaskStatus::Running)
            {
                t.status = TaskStatus::Done;
                LOG_INFO("Commit applied: all daemons converged (task_id={})", t.id);
                break;
            }
        }

        while (m_queue.size() > 5 || (!m_queue.empty() && (m_queue.front().status == TaskStatus::Done ||
                                                           m_queue.front().status == TaskStatus::Failed)))
        {
            m_queue.pop_front();
        }

        sendQueueStatus(serviceManager);
        startNext(serviceManager);
        break;
    }

    case CommitEventType::ReloadFailed:
    {
        for (auto& t : m_queue)
        {
            if (t.status == TaskStatus::Running)
            {
                t.status = TaskStatus::Failed;
                LOG_ERROR(
                    "Commit failed: daemons did not converge on the new config before the reload timeout (task_id={})",
                    t.id);
                break;
            }
        }

        while (m_queue.size() > 5 || (!m_queue.empty() && (m_queue.front().status == TaskStatus::Done ||
                                                           m_queue.front().status == TaskStatus::Failed)))
        {
            m_queue.pop_front();
        }

        sendQueueStatus(serviceManager);
        startNext(serviceManager);
        break;
    }

    default:
        LOG_WARN("Commit event dropped: unhandled type (type={})", static_cast<std::uint32_t>(event.type()));
        break;
    }
}

void CommitService::handleAction(EnginedServiceManager& serviceManager, const CommitAction& action)
{
    switch (action.type())
    {
    case CommitActionType::ApplyCommit:
    {
        Task* running = nullptr;
        for (auto& t : m_queue)
        {
            if (t.status == TaskStatus::Running)
            {
                running = &t;
                break;
            }
        }

        if (!running)
        {
            LOG_ERROR("Commit apply skipped: no running task in the queue");
            return;
        }

        json changes;
        try
        {
            changes = json::parse(running->payload.begin(), running->payload.end());
        }
        catch (const std::exception& e)
        {
            LOG_ERROR("Commit failed: payload is not valid JSON (task_id={}, error={})", running->id, e.what());
            running->status = TaskStatus::Failed;
            sendQueueStatus(serviceManager);
            startNext(serviceManager);
            return;
        }

        if (!changes.is_array())
        {
            LOG_ERROR("Commit failed: payload root is not a JSON array (task_id={})", running->id);
            running->status = TaskStatus::Failed;
            sendQueueStatus(serviceManager);
            startNext(serviceManager);
            return;
        }

        int applied = 0;
        int failed = 0;

        json root = pz::config::Config::runningConfigRoot();

        for (const auto& change : changes)
        {
            const std::string scopeName = change.value("scope", "");
            const std::string domain = change.value("domain", "");

            if (scopeName.empty() || domain.empty() || !change.contains("values"))
            {
                LOG_WARN("Commit change skipped: entry lacks scope, domain or values (task_id={})", running->id);
                failed++;
                continue;
            }

            const json& values = change["values"];
            if (!values.is_object())
            {
                LOG_WARN("Commit change skipped: 'values' is not an object (task_id={}, scope={}, domain={})",
                         running->id, scopeName, domain);
                failed++;
                continue;
            }

            root[scopeName][domain].merge_patch(values);
            LOG_DEBUG("Commit change staged (scope={}, domain={}, keys={})", scopeName, domain, values.size());
            applied++;
        }

        if (applied == 0)
        {
            LOG_ERROR("Commit failed: no valid changes to stage (task_id={}, skipped={})", running->id, failed);
            running->status = TaskStatus::Failed;
            sendQueueStatus(serviceManager);
            startNext(serviceManager);
            return;
        }

        if (!pz::config::Config::commitConfig(root))
        {
            LOG_ERROR("Commit failed: running_config write failed — check the database (task_id={})", running->id);
            running->status = TaskStatus::Failed;
            sendQueueStatus(serviceManager);
            startNext(serviceManager);
            return;
        }

        LOG_INFO("Commit written to running_config; reloading daemons (task_id={}, config_version={}, changes={}, "
                 "skipped={})",
                 running->id, pz::config::Config::runningConfigVersion(), applied, failed);

        static constexpr pz::ipc::IpcDaemon kServiceDaemons[] = {
            pz::ipc::IpcDaemon::Authd,
            pz::ipc::IpcDaemon::Probed,
            pz::ipc::IpcDaemon::Collectord,
            pz::ipc::IpcDaemon::Topologyd,
            pz::ipc::IpcDaemon::Apid
        };

        for (const auto dst : kServiceDaemons)
        {
            auto cfgMsg = std::make_unique<pz::ipc::IpcMessage>();
            cfgMsg->setSrc(pz::ipc::IpcDaemon::Engined);
            cfgMsg->setDst(dst);
            cfgMsg->setCmd(pz::ipc::IpcCmd::ConfigApply);
            cfgMsg->setFlags(pz::ipc::IpcProtocol::toFlag(pz::ipc::IpcFlag::Request));
            serviceManager.txRouter().handleIpcMessage(std::move(cfgMsg));
            LOG_DEBUG("ConfigApply sent (dst={})", pz::ipc::IpcProtocol::daemonToStr(dst));
        }

        pz::config::Config::invalidateConfigCache();

        serviceManager.credentialService().pruneAiCredentials();

        serviceManager.bootstrapService().scheduleServiceReload();
        break;
    }

    default:
        LOG_WARN("Commit action dropped: unhandled type (type={})", static_cast<std::uint32_t>(action.type()));
        break;
    }
}

}
