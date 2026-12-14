#pragma once

#include <nlohmann/json.hpp>

#include <string>
#include <vector>

namespace pz::engined::inventory
{
struct NgfwRow
{
    std::string oid;
    std::string site;
    std::string target;
    std::string name;
    std::string description;
    std::string fingerprint;
};

struct SaseRow
{
    std::string oid;
    std::string site;
    std::string target;
    std::string name;
    std::string description;
    std::string healthUrl;
    std::string healthBody;
};

struct Projection
{
    std::vector<NgfwRow> ngfw;
    std::vector<SaseRow> sase;
};

Projection projectSite(const nlohmann::json& site);

nlohmann::json oidsOf(const std::vector<NgfwRow>& rows);
nlohmann::json oidsOf(const std::vector<SaseRow>& rows);

}
