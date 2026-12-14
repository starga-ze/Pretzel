#pragma once

#include "action/CollectordAction.h"

#include <cstdint>

namespace pz::collectord
{

enum class ApiActionType : std::uint32_t
{
    Unknown = 0,
    RequestKeys = 1,
};

class ApiAction final : public CollectordAction
{
public:
    explicit ApiAction(ApiActionType type);

    ApiActionType type() const;

    void dispatch(CollectordServiceManager& serviceManager) override;

private:
    ApiActionType m_type{ApiActionType::Unknown};
};

}
