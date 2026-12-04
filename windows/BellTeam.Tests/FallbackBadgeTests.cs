using System.Text.Json;
using BellTeam.App;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

public class FallbackBadgeTests
{
    private static Bot Decode(string extra) => JsonSerializer.Deserialize<Bot>("{\"id\":\"b\",\"name\":\"b\",\"displayName\":\"b\",\"model\":\"opus\",\"reasoningEffort\":\"high\",\"fastMode\":true" + extra + "}", BellApi.Json)!;

    [Fact]
    public void FallbackShowsTheFallbackModelAndEffort()
    {
        var bot = Decode(",\"activeFallback\":{\"harness\":\"codex\",\"model\":\"gpt-x\",\"reasoningEffort\":\"low\"}");
        Assert.Equal("gpt-x", bot.ActiveFallback!.Model);
        var label = SeatControlBar.ModelLabel(bot);
        Assert.StartsWith("gpt-x · ", label); Assert.DoesNotContain("opus", label); Assert.DoesNotContain("⚡", label);
    }

    [Theory]
    [InlineData("")]
    [InlineData(",\"activeFallback\":null")]
    public void NoFallbackKeepsTheConfiguredModel(string extra)
    {
        var bot = Decode(extra);
        Assert.Null(bot.ActiveFallback);
        Assert.StartsWith("opus · ", SeatControlBar.ModelLabel(bot)); Assert.EndsWith("⚡", SeatControlBar.ModelLabel(bot));
    }

    [Fact]
    public void FallbackWithoutEffortShowsOnlyTheModel() =>
        Assert.Equal("gpt-x", SeatControlBar.ModelLabel(Decode(",\"activeFallback\":{\"harness\":\"codex\",\"model\":\"gpt-x\"}")));
}
