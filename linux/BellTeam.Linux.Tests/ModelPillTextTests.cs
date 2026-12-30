using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class ModelPillTextTests
{
    [Fact]
    public void ThePillShowsTheCatalogLabelAndNeverTheConfiguredOneInFallback()
    {
        var bot = new Bot { Id = "b1", Name = "n", DisplayName = "n", Model = "gemini-pro-orchestrator", ModelLabel = "Orchestrator (Carbon)" };
        Assert.Equal("Orchestrator (Carbon)", SeatControlBar.PillText(bot));
        Assert.Equal("gemini-pro-orchestrator", SeatControlBar.PillText(bot with { ModelLabel = null }));
        Assert.Equal("Sol", SeatControlBar.PillText(bot with { ActiveFallback = new ActiveFallback(Model: "sol", ModelLabel: "Sol") }));
        Assert.Equal("sol", SeatControlBar.PillText(bot with { ActiveFallback = new ActiveFallback(Model: "sol") }));
    }
}
