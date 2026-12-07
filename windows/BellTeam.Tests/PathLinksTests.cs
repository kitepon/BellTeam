using System.Text.Json;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

public sealed class PathLinksTests
{
    [Theory]
    [InlineData("see docs/plan.md now", "docs/plan.md")]
    [InlineData("file src/foo.mjs.", "src/foo.mjs")]
    [InlineData("A/B and iOS/Mac", null)]
    [InlineData("1.5/2.0", null)]
    [InlineData("https://host/a/b.html tail", null)]
    [InlineData("see /srv/x/a.md", "/srv/x/a.md")]
    public void RelativePathsNeedASlashAndAnExtension(string text, string? expected)
        => Assert.Equal(expected, PathLinks.Path.Match(text) is { Success: true } match ? match.Value : null);

    [Theory]
    [InlineData("file:///srv/a.md#L12", "/srv/a.md")]
    [InlineData("file:///srv/a%20b.md", "/srv/a b.md")]
    [InlineData("https://x/a.md", null)]
    public void FileLinksBecomeServerPaths(string address, string? expected) => Assert.Equal(expected, PathLinks.FromFileUrl(address));

    [Fact]
    public void BrowserSessionOpenedIsQuietAndFirstForBotIsZeroToOne()
    {
        using var first = JsonDocument.Parse("""{"type":"browser_session_opened","ownerBotId":"bot-a","previousCountForBot":0,"activeCountForBot":1}""");
        using var second = JsonDocument.Parse("""{"type":"browser_session_opened","ownerBotId":null,"previousCountForBot":1,"activeCountForBot":2}""");
        Assert.False(GoalEvents.ShouldReload(first.RootElement, false));
        Assert.True(BrowserSessionOpened.From(first.RootElement)!.FirstForBot);
        Assert.False(BrowserSessionOpened.From(second.RootElement)!.FirstForBot);
    }
}
