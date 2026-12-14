#pragma once

#include <cstddef>
#include <string>

namespace pz::algorithm
{
std::string toHex(const void* data, std::size_t len, bool upper = false);

std::string randomHex(std::size_t nBytes);

}
