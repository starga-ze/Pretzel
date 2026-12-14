#include "util/PasswordHash.h"

#include "algorithm/Hex.h"

#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/sha.h>

#include <cstdlib>
#include <string>
#include <vector>

namespace pz::util
{

namespace
{

constexpr char kPrefix[] = "pbkdf2$";
constexpr std::size_t kDigestLen = 32;
constexpr std::size_t kSaltBytes = 16;

bool constantTimeEquals(const std::string& a, const std::string& b)
{
    if (a.size() != b.size())
        return false;
    return CRYPTO_memcmp(a.data(), b.data(), a.size()) == 0;
}

std::string pbkdf2Hex(const std::string& password, const std::string& salt, int iterations)
{
    if (iterations <= 0)
        return {};

    unsigned char out[kDigestLen];
    if (PKCS5_PBKDF2_HMAC(password.data(), static_cast<int>(password.size()),
                          reinterpret_cast<const unsigned char*>(salt.data()), static_cast<int>(salt.size()),
                          iterations, EVP_sha256(), static_cast<int>(sizeof(out)), out) != 1)
    {
        return {};
    }
    return pz::algorithm::toHex(out, sizeof(out));
}

std::string legacySha256Hex(const std::string& password, const std::string& salt)
{
    const std::string input = password + salt;

    unsigned char digest[SHA256_DIGEST_LENGTH];
    unsigned int len = 0;
    if (EVP_Digest(input.data(), input.size(), digest, &len, EVP_sha256(), nullptr) != 1)
        return {};

    return pz::algorithm::toHex(digest, len);
}

bool parseStored(const std::string& stored, int& iterations, std::string& hex)
{
    if (stored.rfind(kPrefix, 0) != 0)
        return false;

    const auto costStart = sizeof(kPrefix) - 1;
    const auto sep = stored.find('$', costStart);
    if (sep == std::string::npos)
        return false;

    const std::string costStr = stored.substr(costStart, sep - costStart);
    if (costStr.empty() || costStr.find_first_not_of("0123456789") != std::string::npos)
        return false;

    iterations = std::atoi(costStr.c_str());
    hex = stored.substr(sep + 1);
    return iterations > 0 && !hex.empty();
}

}

std::string hashPassword(const std::string& password, const std::string& salt)
{
    const std::string hex = pbkdf2Hex(password, salt, kPbkdf2Iterations);
    if (hex.empty())
        return {};

    return std::string(kPrefix) + std::to_string(kPbkdf2Iterations) + "$" + hex;
}

bool verifyPassword(const std::string& password, const std::string& salt, const std::string& stored)
{
    if (stored.empty())
        return false;

    int iterations = 0;
    std::string expected;

    if (parseStored(stored, iterations, expected))
    {
        const std::string actual = pbkdf2Hex(password, salt, iterations);
        return !actual.empty() && constantTimeEquals(actual, expected);
    }

    const std::string legacy = legacySha256Hex(password, salt);
    return !legacy.empty() && constantTimeEquals(legacy, stored);
}

bool needsRehash(const std::string& stored)
{
    int iterations = 0;
    std::string hex;
    if (!parseStored(stored, iterations, hex))
        return true;

    return iterations < kPbkdf2Iterations;
}

std::string generateSalt()
{
    return pz::algorithm::randomHex(kSaltBytes);
}

}
