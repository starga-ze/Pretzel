#pragma once

#include <optional>
#include <string>

namespace pz::util
{
namespace secret
{
std::string keyPath();

bool available();

std::optional<std::string> encrypt(const std::string& plaintext);
std::optional<std::string> decrypt(const std::string& encoded);

}

}
