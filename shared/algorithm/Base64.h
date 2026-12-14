#pragma once

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace pz::algorithm
{
enum class Base64Alphabet
{
    Standard,
    UrlSafe,
};

enum class Base64Strictness
{
    Reject,

    SkipInvalid,
};

std::string base64Encode(const void* data, std::size_t len, Base64Alphabet alphabet = Base64Alphabet::Standard,
                         bool pad = true);

std::string base64Encode(const std::string& in, Base64Alphabet alphabet = Base64Alphabet::Standard, bool pad = true);

std::string base64Encode(const std::vector<std::uint8_t>& in, Base64Alphabet alphabet = Base64Alphabet::Standard,
                         bool pad = true);

bool base64Decode(const std::string& in, std::vector<std::uint8_t>& out,
                  Base64Strictness strictness = Base64Strictness::Reject);

}
