using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Headless;
using Avalonia.Input;
using Avalonia.Interactivity;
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
        // Off: the endless arcs keep the headless window rendering, and each input then takes most of a second in software (minutes here).
        var motion = LatticeLook.Motion; LatticeLook.Motion = false;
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
            // A phone rotating: narrow and tall, then low, and back. The panel moves between grids and stays inside the window.
            window.MinWidth = window.MinHeight = 0;
            foreach (var (width, height) in new[] { (400d, 800d), (850d, 320d), (400d, 800d), (900d, 600d) })
            {
                window.Width = width; window.Height = height;
                for (var pass = 0; pass < 3; pass++) { window.UpdateLayout(); Dispatcher.UIThread.RunJobs(); }
                var at = panel.TranslatePoint(new Point(), window)!.Value;
                Assert.True(at.X >= 0 && at.Y >= 0 && at.X + panel.Bounds.Width <= width + .5 && at.Y + panel.Bounds.Height <= height + .5, $"{width}x{height}: {at} {panel.Bounds.Size}");
                Assert.True(panel.Bounds.Height >= Math.Min(height, LatticeDetailPanel.Tall) / 2, $"{width}x{height}: {panel.Bounds.Size}");
            }
        }
        finally { window.Close(); LatticeLook.Motion = motion; }
    });

    [Fact]
    public Task AStoredCardSaysWhereItsDetailsWent() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("detail")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask) { Width = 900, Height = 600 };
        try
        {
            window.Show(); window.OpenChart("lattice");
            var chart = window.Chart!;
            for (var wait = 0; wait < 100 && chart.Feed.Snapshot is null; wait++) await Task.Delay(20);
            window.UpdateLayout();
            chart.OpenDetail("p1/t03", morph: false);
            window.UpdateLayout(); Dispatcher.UIThread.RunJobs(); window.UpdateLayout();
            var panel = window.GetVisualDescendants().OfType<LatticeDetailPanel>().Single();
            Assert.Contains(panel.GetVisualDescendants().OfType<TextBlock>(), text => text.Text == LinuxStrings.LatticeWindow_StoredElsewhere);
        }
        finally { window.Close(); }
    });

    // A redraw restores the focus; the focus must not scroll the body to the focused control.
    [Fact]
    public Task ARedrawWithFocusInTheDetailKeepsTheReadingPlace() => Ui.Run(async () =>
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
            void Settle() { window.UpdateLayout(); Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); }
            chart.OpenDetail("p1/t08", morph: false); Settle();
            var panel = window.GetVisualDescendants().OfType<LatticeDetailPanel>().Single();
            Button All() => panel.GetVisualDescendants().OfType<Button>().Single(button => button.Tag as string == "all:memo");
            All().Focus(); All().RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Settle();
            var body = panel.GetVisualDescendants().OfType<ScrollViewer>().Single(view => view.Content is StackPanel);
            body.Offset = new Vector(0, 900); Settle();
            Assert.True(All().IsFocused); Assert.Equal(900, body.Offset.Y);
            chart.OpenDetail("p1/t08", morph: false); Settle();
            Assert.True(All().IsFocused); Assert.Equal(900, body.Offset.Y);
        }
        finally { window.Close(); }
    });
}
