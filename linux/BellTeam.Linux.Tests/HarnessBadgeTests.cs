namespace BellTeam.Linux;

public sealed class HarnessBadgeTests
{
    [Theory]
    [InlineData("antigravity", "#6147D4")] [InlineData("claude", "#D97757")] [InlineData("codex", "#10A37F")]
    [InlineData("gemini", "#3B82F6")] [InlineData("grok", "#1F2937")] [InlineData("cursor", "#0EA5E9")] [InlineData("gemini-web", "#1A73E8")] [InlineData("other-cli", "#6147D4")]
    public void EachHarnessHasItsOwnColorAndTheUnknownOneTheChip(string harness, string color)
    {
        Assert.Equal(color, HarnessBadge.Look(harness).Color);
        Assert.NotEmpty(HarnessBadge.Look(harness).Path);
    }

    [Fact]
    public void TheSevenHarnessesAndTheDefaultDrawEightDifferentMotifs() => Assert.Equal(8, new[] { "antigravity", "claude", "codex", "gemini", "gemini-web", "grok", "cursor", "x" }.Select(id => HarnessBadge.Look(id).Path).Distinct().Count());
}
