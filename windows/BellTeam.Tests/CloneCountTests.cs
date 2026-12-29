using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// work-graph behavior-spec.md "Active clones": total = 1 + activeCloneCount; absent or 0 draws nothing.
public sealed class CloneCountTests
{
    [Fact]
    public void TheTotalCountsTheMainSeatAndAbsentMeansNothing()
    {
        Assert.Null(CloneCount.Badge(0));
        Assert.Equal("×2", CloneCount.Badge(1));
        Assert.Equal("×13", CloneCount.Badge(12));
        var bot = System.Text.Json.JsonSerializer.Deserialize<Bot>("""{"id":"a","name":"a","displayName":"a","activeCloneCount":2}""", BellApi.Json)!;
        Assert.Equal("×3", new ConversationEntry(new("a", false), "a", "", default, bot, null).CloneBadge);
        Assert.Null(new ConversationEntry(new("a", false), "a", "", default, bot with { ActiveCloneCount = 0 }, null).CloneBadge);
        using var node = System.Text.Json.JsonDocument.Parse("""{"botId":"a","name":"a","color":"violet","state":"working","activeCloneCount":1}""");
        Assert.Equal(1, WorkGraphNode.From(node.RootElement).ActiveCloneCount);
        using var plain = System.Text.Json.JsonDocument.Parse("""{"botId":"a","name":"a","color":"violet","state":"working"}""");
        Assert.Equal(0, WorkGraphNode.From(plain.RootElement).ActiveCloneCount);
    }
}
