#pragma once

#include <string>

namespace pz::util
{
constexpr int kPbkdf2Iterations = 210000;

std::string hashPassword(const std::string& password, const std::string& salt);

bool verifyPassword(const std::string& password, const std::string& salt, const std::string& stored);

bool needsRehash(const std::string& stored);

std::string generateSalt();

}
