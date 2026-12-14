#include "algorithm/TicketMap.h"

#include <gtest/gtest.h>

#include <string>

using pz::algorithm::TicketMap;

TEST(TicketMap, TicketsStartAtOneSoZeroStaysAvailableAsNoTicket)
{
    TicketMap<std::string> map;
    EXPECT_EQ(1u, map.next());
}

TEST(TicketMap, TicketsAreMonotonicAndNeverRepeat)
{
    TicketMap<std::string> map;

    std::uint32_t previous = 0;
    for (int i = 0; i < 1000; ++i)
    {
        const std::uint32_t ticket = map.next();
        EXPECT_GT(ticket, previous);
        previous = ticket;
    }
}

TEST(TicketMap, EachMapCountsIndependently)
{
    TicketMap<std::string> a;
    TicketMap<std::string> b;

    a.next();
    a.next();

    EXPECT_EQ(1u, b.next());
}

TEST(TicketMap, AResultIsReturnedOnceAndThenGone)
{
    TicketMap<std::string> map;
    const auto ticket = map.next();

    map.put(ticket, R"({"status":"done"})");

    const auto first = map.take(ticket);
    ASSERT_TRUE(first.has_value());
    EXPECT_EQ(R"({"status":"done"})", *first);

    EXPECT_FALSE(map.take(ticket).has_value()) << "polling is a drain, not a read";
}

TEST(TicketMap, AnUnknownTicketYieldsNothing)
{
    TicketMap<std::string> map;
    EXPECT_FALSE(map.take(999).has_value());
    EXPECT_FALSE(map.take(0).has_value());
}

TEST(TicketMap, PuttingTwiceUnderOneTicketKeepsTheLastValue)
{
    TicketMap<std::string> map;
    map.put(7, "first");
    map.put(7, "second");

    EXPECT_EQ("second", *map.take(7));
}

TEST(TicketMap, TicketsDoNotInterfereWithEachOther)
{
    TicketMap<std::string> map;
    map.put(1, "one");
    map.put(2, "two");

    EXPECT_EQ("one", *map.take(1));
    EXPECT_EQ("two", *map.take(2)) << "draining one ticket must not disturb another";
}

TEST(TicketMap, PeekReadsWithoutDraining)
{
    TicketMap<std::string> map;
    map.put(1, "partial answer so far");

    ASSERT_NE(nullptr, map.peek(1));
    EXPECT_EQ("partial answer so far", *map.peek(1));
    EXPECT_EQ(1u, map.size());

    EXPECT_EQ(nullptr, map.peek(2)) << "an unknown ticket has nothing to look at";
}

TEST(TicketMap, DiscardDropsAnEntryNobodyWillPollFor)
{
    TicketMap<std::string> map;
    map.put(1, "accumulated");

    map.discard(1);
    EXPECT_FALSE(map.contains(1));
    EXPECT_EQ(0u, map.size());

    map.discard(999);
}

TEST(TicketMap, SubscriptAccumulatesInPlace)
{
    TicketMap<std::string> map;

    map[1] += "Hello";
    map[1] += ", world";

    EXPECT_EQ("Hello, world", *map.peek(1));
}

TEST(TicketMap, ClearsWholesaleOnceItPassesItsBound)
{
    TicketMap<std::string> map(4);

    for (std::uint32_t i = 1; i <= 5; ++i)
        map.put(i, "x");
    EXPECT_EQ(5u, map.size()) << "the bound is a ceiling to exceed, not to stop at";

    map.put(6, "fresh");
    EXPECT_EQ(1u, map.size());
    EXPECT_EQ("fresh", *map.peek(6)) << "the value that triggered the clear must survive it";
}

TEST(TicketMap, TheSubscriptPathIsBoundedToo)
{
    TicketMap<std::string> map(4);

    for (std::uint32_t i = 1; i <= 5; ++i)
        map[i] = "x";

    map[6] = "fresh";
    EXPECT_EQ(1u, map.size());
    EXPECT_EQ("fresh", *map.peek(6));
}

TEST(TicketMap, ADefaultMapBoundsAtTwoHundredAndFiftySix)
{
    TicketMap<std::string> map;
    EXPECT_EQ(256u, map.bound());

    for (std::uint32_t i = 1; i <= 257; ++i)
        map.put(i, "x");
    EXPECT_EQ(257u, map.size());

    map.put(258, "fresh");
    EXPECT_EQ(1u, map.size());
}

TEST(TicketMap, AZeroBoundFallsBackToTheDefaultRatherThanClearingEveryTime)
{
    TicketMap<std::string> map(0);
    EXPECT_EQ(256u, map.bound());

    map.put(1, "kept");
    map.put(2, "also kept");
    EXPECT_EQ(2u, map.size());
}

namespace
{

struct ChatContextLike
{
    std::string thread;
    int turn{0};
};

}

TEST(TicketMap, HoldsAMoveOnlyStyleStructAsWellAsAString)
{
    TicketMap<ChatContextLike> map;
    map.put(1, ChatContextLike{"thread-a", 3});

    const auto taken = map.take(1);
    ASSERT_TRUE(taken.has_value());
    EXPECT_EQ("thread-a", taken->thread);
    EXPECT_EQ(3, taken->turn);
    EXPECT_FALSE(map.contains(1));
}
