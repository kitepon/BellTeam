using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// members/profiles.md "Model pill display label".
public sealed class ModelPillTests
{
    private static Bot Read(string extra) => System.Text.Json.JsonSerializer.Deserialize<Bot>($$"""{"id":"a","name":"a","displayName":"a","model":"gemini-pro-orchestrator"{{extra}}}""", BellApi.Json)!;

    [Fact]
    public void ThePillShowsTheCatalogNameAndTheRawIdWithoutOne()
    {
        Assert.Equal("Orchestrator (Carbon)", ModelPill.Name(Read(""","modelLabel":"Orchestrator (Carbon)" """)));
        Assert.Equal("gemini-pro-orchestrator", ModelPill.Name(Read("")));
        Assert.Equal("gemini-pro-orchestrator", ModelPill.Name(Read(""","modelLabel":"" """)));
        Assert.StartsWith("Orchestrator (Carbon)", SeatControlBar.ModelLabel(Read(""","modelLabel":"Orchestrator (Carbon)" """)));
    }

    [Fact]
    public void InFallbackTheConfiguredNameIsNeverShown()
    {
        var labelled = ""","modelLabel":"Configured","activeFallback":{"harness":"claude","model":"raw-fallback","modelLabel":"Fallback name"}""";
        Assert.Equal("Fallback name", ModelPill.Name(Read(labelled)));
        Assert.Equal("raw-fallback", ModelPill.Name(Read(""","modelLabel":"Configured","activeFallback":{"harness":"claude","model":"raw-fallback"}""")));
    }
}
