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

    // A linked member is drawn see-through: the back copy of its stacked avatar must not show inside the front tile.
    [Fact]
    public Task TheBackCopyDoesNotShowThroughADimmedFrontTile() => Ui.Run(() =>
    {
        Assert.Equal(FrontTile(""), FrontTile(",\"activeCloneCount\":1"));
        return Task.CompletedTask;
    });

    private static byte[] FrontTile(string clones)
    {
        var canvas = new WorkGraphCanvas(clock: () => 1010);
        using var data = JsonDocument.Parse("""{"epoch":"e","version":1,"degraded":[],"nodes":[{"botId":"b1","name":"ラピ","color":"violet","state":"linked"__}],"edges":[]}""".Replace("__", clones));
        var host = new Border { Background = WorkGraphText.Canvas, Child = canvas, Width = 400, Height = 400 };
        var size = new Size(400, 400);
        host.Measure(size); host.Arrange(new Rect(size));
        canvas.Frame(1000);
        canvas.Model.Receive("snapshot", data.RootElement, 1000);
        canvas.Frame(1010);
        using var bitmap = new RenderTargetBitmap(new PixelSize(400, 400), new Vector(96, 96));
        bitmap.Render(host);
        var avatar = canvas.Model.Frames(canvas.Model.Bodies["b1"], 1010).Avatar;
        var inner = new PixelRect((int)(avatar.X + avatar.Width * 0.2), (int)(avatar.Y + avatar.Height * 0.2), (int)(avatar.Width * 0.6), (int)(avatar.Height * 0.6));
        var pixels = new byte[inner.Width * inner.Height * 4];
        var handle = System.Runtime.InteropServices.GCHandle.Alloc(pixels, System.Runtime.InteropServices.GCHandleType.Pinned);
        try { bitmap.CopyPixels(inner, handle.AddrOfPinnedObject(), pixels.Length, inner.Width * 4); } finally { handle.Free(); }
        Assert.True(pixels.Distinct().Count() > 8, $"the node was not drawn: avatar={avatar} values={pixels.Distinct().Count()}");
        return pixels;
    }
}
