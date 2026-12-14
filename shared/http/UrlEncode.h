#pragma once

#include <string>

namespace pz::http
{
std::string urlEncode(const std::string& raw);

std::string urlDecode(const std::string& encoded);

int hexDigit(unsigned char c);

}
