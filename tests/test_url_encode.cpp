#include "http/UrlEncode.h"

#include <gtest/gtest.h>

#include <string>

using pz::http::urlEncode;

TEST(UrlEncode, LeavesUnreservedCharactersAlone)
{
    EXPECT_EQ("abcXYZ", urlEncode("abcXYZ"));
    EXPECT_EQ("0123456789", urlEncode("0123456789"));
    EXPECT_EQ("-._~", urlEncode("-._~"));
}

TEST(UrlEncode, EncodesSpaceAsPercentTwenty)
{
    EXPECT_EQ("%20", urlEncode(" "));
    EXPECT_EQ("a%20b", urlEncode("a b"));
}

TEST(UrlEncode, EncodesTheDelimitersThatWouldBreakAQueryString)
{
    EXPECT_EQ("%26", urlEncode("&"));
    EXPECT_EQ("%3D", urlEncode("="));
    EXPECT_EQ("%3F", urlEncode("?"));
    EXPECT_EQ("%23", urlEncode("#"));
    EXPECT_EQ("%2F", urlEncode("/"));
    EXPECT_EQ("%2B", urlEncode("+"));
    EXPECT_EQ("%25", urlEncode("%"));
}

TEST(UrlEncode, EncodesXmlSyntaxUsedByThePanosCommandApi)
{
    EXPECT_EQ("%3Cshow%3E", urlEncode("<show>"));
    EXPECT_EQ("%3C%2Fshow%3E", urlEncode("</show>"));
}

TEST(UrlEncode, UsesUppercaseHexDigits)
{
    EXPECT_EQ("%3F", urlEncode("?"));
    EXPECT_EQ("%2F", urlEncode("/"));
    EXPECT_EQ("%FF", urlEncode("\xff"));
}

TEST(UrlEncode, EncodesEachByteOfMultibyteUtf8)
{
    EXPECT_EQ("%ED%95%9C", urlEncode("\xed\x95\x9c"));
}

TEST(UrlEncode, EncodesControlCharacters)
{
    EXPECT_EQ("%0A", urlEncode("\n"));
    EXPECT_EQ("%0D", urlEncode("\r"));
    EXPECT_EQ("%09", urlEncode("\t"));
}

TEST(UrlEncode, EncodesAnEmbeddedNulRatherThanTruncating)
{
    const std::string withNul("a\0b", 3);

    EXPECT_EQ("a%00b", urlEncode(withNul));
}

TEST(UrlEncode, ReturnsEmptyForEmptyInput)
{
    EXPECT_EQ("", urlEncode(""));
}

TEST(UrlEncode, HandlesARealisticPassword)
{
    EXPECT_EQ("p%40ss%20w%2Frd%21%23%24", urlEncode("p@ss w/rd!#$"));
}

TEST(UrlEncode, IsNotIdempotent)
{
    EXPECT_EQ("%2520", urlEncode(urlEncode(" ")));
}

TEST(UrlDecode, ReversesWhatUrlEncodeProduces)
{
    for (const char* raw : {"", "plain", "a b", "a/b?c=d&e", "%", "+", "ünïcode", "tab\there",
                            "!*'();:@&=+$,/?#[]"})
    {
        EXPECT_EQ(raw, pz::http::urlDecode(pz::http::urlEncode(raw))) << "raw '" << raw << "'";
    }
}

TEST(UrlDecode, DecodesPercentEscapesInEitherCase)
{
    EXPECT_EQ("a b", pz::http::urlDecode("a%20b"));
    EXPECT_EQ("a/b", pz::http::urlDecode("a%2Fb"));
    EXPECT_EQ("a/b", pz::http::urlDecode("a%2fb")) << "lower-case hex is just as valid";
    EXPECT_EQ("ünïcode", pz::http::urlDecode("%C3%BCn%C3%AFcode")) << "multi-byte UTF-8 survives byte by byte";
}

TEST(UrlDecode, ReadsPlusAsASpace)
{
    EXPECT_EQ("a b", pz::http::urlDecode("a+b"));
    EXPECT_EQ("a b", pz::http::urlDecode("a%20b"));
    EXPECT_EQ("a%20b", pz::http::urlEncode("a b")) << "the forward direction stays path-safe";
}

TEST(UrlDecode, LeavesAMalformedEscapeAsTyped)
{
    EXPECT_EQ("100%", pz::http::urlDecode("100%"));
    EXPECT_EQ("50%x", pz::http::urlDecode("50%x"));
    EXPECT_EQ("%zz", pz::http::urlDecode("%zz"));
    EXPECT_EQ("%2", pz::http::urlDecode("%2")) << "truncated at the end of the value";
}

TEST(UrlDecode, PassesThroughWhatNeedsNoDecoding)
{
    EXPECT_EQ("", pz::http::urlDecode(""));
    EXPECT_EQ("abcDEF012-._~", pz::http::urlDecode("abcDEF012-._~"));
}

TEST(UrlDecode, DecodesAnEscapedPercentWithoutRunningOnIntoTheNextByte)
{
    EXPECT_EQ("%20", pz::http::urlDecode("%2520"));
    EXPECT_EQ(" ", pz::http::urlDecode(pz::http::urlDecode("%2520")));
}
