using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Headless;
using Avalonia.Input;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// screen-spec "詳細: layout and order": the panel stays inside the chart area, and the wheel over a long 設計メモ scrolls the body to the end.
public sealed class LatticeDetailTests
{
    [Fact]
    public Task ALongDetailStaysOnScreenAndScrollsPastItsMemo() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("detail-long")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask) { Width = 900, Height = 600 };
        try
        {
            window.Show(); window.OpenChart("lattice");
            var chart = window.Chart!;
            for (var wait = 0; wait < 100 && chart.Feed.Snapshot is null; wait++) await Task.Delay(20);
            window.UpdateLayout();
            chart.OpenDetail("p1/t08", morph: false);
            window.UpdateLayout(); Dispatcher.UIThread.RunJobs(); window.UpdateLayout();
            var panel = window.GetVisualDescendants().OfType<Control>().Single(control => AutomationProperties.GetAutomationId(control) == "lattice-detail");
            var bottom = panel.TranslatePoint(new Point(0, panel.Bounds.Height), window)!.Value.Y;
            Assert.InRange(bottom, 0, 600);
            var body = panel.GetVisualDescendants().OfType<ScrollViewer>().Where(view => view.Extent.Height > view.Viewport.Height).OrderByDescending(view => view.Bounds.Height).First();
            var over = panel.TranslatePoint(new Point(panel.Bounds.Width / 2, panel.Bounds.Height - 40), window)!.Value;
            for (var turn = 0; turn < 150; turn++) window.MouseWheel(over, new Vector(0, -1), RawInputModifiers.None);
            window.UpdateLayout();
            Assert.True(body.Offset.Y >= body.Extent.Height - body.Viewport.Height - 1, $"offset {body.Offset.Y} of {body.Extent.Height - body.Viewport.Height}");
        }
        finally { window.Close(); }
    });
}
