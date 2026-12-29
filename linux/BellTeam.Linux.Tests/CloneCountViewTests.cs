using System.Text.Json;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Media.Imaging;
using BellTeam.Core;

namespace BellTeam.Linux;

// work-graph behavior-spec.md "Active clones": the node's spoken label ends with ×total.
public sealed class CloneCountViewTests
{
    [Fact]
    public Task ANodeWithClonesSaysItsTotal() => Ui.Run(() =>
    {
        var canvas = new WorkGraphCanvas(clock: () => 1000);
        using var data = JsonDocument.Parse("""{"epoch":"e","version":1,"degraded":[],"nodes":[{"botId":"b1","name":"ネオン","color":"violet","state":"working","activeSince":"1970-01-01T00:00:00Z","activeCloneCount":3},{"botId":"b2","name":"ラピ","color":"violet","state":"linked","activeCloneCount":1},{"botId":"b3","name":"モリー","color":"violet","state":"working","activeSince":"1970-01-01T00:00:00Z"}],"edges":[]}""");
        canvas.Model.Receive("snapshot", data.RootElement, 1000);
        Assert.EndsWith("、×4", canvas.Describe(new WorkGraphItem(true, "b1")));
        Assert.DoesNotContain("×", canvas.Describe(new WorkGraphItem(true, "b3")));
        return Task.CompletedTask;
    });
}
