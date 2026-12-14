#pragma once

#include <chrono>
#include <ctime>
#include <string>

namespace pz::algorithm
{
std::string utcTimestamp(std::chrono::system_clock::time_point at);

std::string utcTimestamp();

}
