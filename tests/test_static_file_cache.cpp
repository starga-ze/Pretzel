#include "http/StaticFileCache.h"

#include <gtest/gtest.h>

#include <string>

using pz::http::StaticFileCache;

TEST(StaticFileSafety, AcceptsOrdinaryAbsolutePaths)
{
    EXPECT_TRUE(StaticFileCache::safeTarget("/"));
    EXPECT_TRUE(StaticFileCache::safeTarget("/index.html"));
    EXPECT_TRUE(StaticFileCache::safeTarget("/js/main.js"));
    EXPECT_TRUE(StaticFileCache::safeTarget("/css/main.css"));
}

TEST(StaticFileSafety, RejectsAnEmptyTarget)
{
    EXPECT_FALSE(StaticFileCache::safeTarget(""));
}

TEST(StaticFileSafety, RejectsARelativeTarget)
{
    EXPECT_FALSE(StaticFileCache::safeTarget("index.html"));
    EXPECT_FALSE(StaticFileCache::safeTarget("js/main.js"));
}

TEST(StaticFileSafety, RejectsParentDirectoryTraversal)
{
    EXPECT_FALSE(StaticFileCache::safeTarget("/../etc/passwd"));
    EXPECT_FALSE(StaticFileCache::safeTarget("/js/../../etc/shadow"));
    EXPECT_FALSE(StaticFileCache::safeTarget("/.."));
}

TEST(StaticFileSafety, RejectsTraversalHiddenMidPath)
{
    EXPECT_FALSE(StaticFileCache::safeTarget("/assets/../../../root/.ssh/id_rsa"));
}

TEST(StaticFileSafety, RejectsAnyDoubleDotEvenInAFilename)
{
    EXPECT_FALSE(StaticFileCache::safeTarget("/a..b.html"));
}

TEST(StaticFileNormalize, RootBecomesIndex)
{
    EXPECT_EQ("/index.html", StaticFileCache::normalize("/"));
}

TEST(StaticFileNormalize, LeavesAPathThatAlreadyHasAnExtension)
{
    EXPECT_EQ("/index.html", StaticFileCache::normalize("/index.html"));
    EXPECT_EQ("/js/main.js", StaticFileCache::normalize("/js/main.js"));
    EXPECT_EQ("/favicon.ico", StaticFileCache::normalize("/favicon.ico"));
}

TEST(StaticFileNormalize, AppendsHtmlToAnExtensionlessLastSegment)
{
    EXPECT_EQ("/settings.html", StaticFileCache::normalize("/settings"));
    EXPECT_EQ("/home.html", StaticFileCache::normalize("/home"));
}

TEST(StaticFileNormalize, OnlyTheLastSegmentDecides)
{
    EXPECT_EQ("/v1.2/settings.html", StaticFileCache::normalize("/v1.2/settings"));
}

TEST(StaticFileNormalize, IsIdempotent)
{
    const std::string once = StaticFileCache::normalize("/settings");
    EXPECT_EQ(once, StaticFileCache::normalize(once));
}

TEST(StaticFileContentType, MapsTheAssetTypesTheUiShips)
{
    EXPECT_EQ("text/html; charset=utf-8", StaticFileCache::contentType("/index.html"));
    EXPECT_EQ("application/javascript; charset=utf-8", StaticFileCache::contentType("/js/main.js"));
    EXPECT_EQ("text/css; charset=utf-8", StaticFileCache::contentType("/css/main.css"));
    EXPECT_EQ("application/json; charset=utf-8", StaticFileCache::contentType("/data.json"));
    EXPECT_EQ("image/svg+xml", StaticFileCache::contentType("/icon.svg"));
    EXPECT_EQ("image/png", StaticFileCache::contentType("/logo.png"));
    EXPECT_EQ("image/x-icon", StaticFileCache::contentType("/favicon.ico"));
}

TEST(StaticFileContentType, FallsBackToPlainTextForAnythingElse)
{
    EXPECT_EQ("text/plain; charset=utf-8", StaticFileCache::contentType("/README"));
    EXPECT_EQ("text/plain; charset=utf-8", StaticFileCache::contentType("/archive.tar.gz"));
    EXPECT_EQ("text/plain; charset=utf-8", StaticFileCache::contentType(""));
}

TEST(StaticFileContentType, MatchesOnTheSuffixNotASubstring)
{
    EXPECT_EQ("text/html; charset=utf-8", StaticFileCache::contentType("/js.html"));
    EXPECT_EQ("text/plain; charset=utf-8", StaticFileCache::contentType("/main.js.bak"));
}

TEST(StaticFileContentType, TextTypesCarryACharset)
{
    for (const char* target : {"/a.html", "/a.js", "/a.css", "/a.json"})
    {
        EXPECT_NE(std::string::npos, StaticFileCache::contentType(target).find("charset=utf-8"))
            << "missing charset for " << target;
    }
}

TEST(StaticFileEtag, IsStableForTheSameBody)
{
    const std::string body = "console.log('hi');";
    EXPECT_EQ(StaticFileCache::makeEtag(body), StaticFileCache::makeEtag(body));
}

TEST(StaticFileEtag, ChangesWhenTheBodyChanges)
{
    EXPECT_NE(StaticFileCache::makeEtag("a"), StaticFileCache::makeEtag("b"));
    EXPECT_NE(StaticFileCache::makeEtag("console.log(1)"), StaticFileCache::makeEtag("console.log(2)"));
}

TEST(StaticFileEtag, DistinguishesBodiesOfDifferentLength)
{
    EXPECT_NE(StaticFileCache::makeEtag("abc"), StaticFileCache::makeEtag("abcabc"));

    EXPECT_NE(StaticFileCache::makeEtag(""), StaticFileCache::makeEtag(std::string("\0", 1)));
    EXPECT_NE(StaticFileCache::makeEtag(std::string("a\0", 2)), StaticFileCache::makeEtag("a"));
}

TEST(StaticFileEtag, IsQuotedAsHttpRequires)
{
    const std::string etag = StaticFileCache::makeEtag("body");

    ASSERT_GE(etag.size(), 2u);
    EXPECT_EQ('"', etag.front());
    EXPECT_EQ('"', etag.back());
}

TEST(StaticFileEtag, HandlesAnEmptyBody)
{
    const std::string etag = StaticFileCache::makeEtag("");

    EXPECT_FALSE(etag.empty());
    EXPECT_EQ('"', etag.front());
}

TEST(StaticFileEtag, IsOrderSensitive)
{
    EXPECT_NE(StaticFileCache::makeEtag("ab"), StaticFileCache::makeEtag("ba"));
}
