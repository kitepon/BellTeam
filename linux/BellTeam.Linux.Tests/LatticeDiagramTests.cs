using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Media;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// app-contract.md 図面 tab: the tab only with chart.diagrams, drill-down and back, a part's tasks, and the visit from 「図面で見る」.
public sealed class LatticeDiagramTests
{
    [Fact]
    public void ALargeDrawingOpensReadableAndASmallOneFitted()
    {
        var phone = new Avalonia.Size(400, 600);
        Assert.Null(LatticeDiagramView.Opening(phone, new(500, 500), null));
        // Wide: top left, and centred on the side that already fits.
        Assert.Equal((.65, 8d, 300 - 200 * .65 / 2), LatticeDiagramView.Opening(phone, new(2000, 200), null));
        // The task's part is brought to the middle, without leaving blank space past the drawing's edge.
        var focused = LatticeDiagramView.Opening(phone, new(2000, 2000), new Avalonia.Rect(950, 1900, 100, 100))!.Value;
        Assert.Equal(200 - 1000 * .65, focused.X, 6);
        Assert.Equal(600 - 8 - 2000 * .65, focused.Y, 6);
    }

    [Fact]
    public Task TheTabDrillsDownListsTasksAndReturnsToTheDetail() => Ui.Run(async () =>
    {
        var motion = LatticeLook.Motion; var view = LatticeChartPage.View; LatticeLook.Motion = false; LatticeChartPage.View = "tree";
        var fixture = new LatticeFixture("diagram");
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, fixture));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask) { Width = 1200, Height = 800 };
        IEnumerable<Control> All(string id) => window.GetVisualDescendants().OfType<Control>().Where(control => AutomationProperties.GetAutomationId(control) == id);
        async Task Until(Func<bool> done)
        {
            for (var wait = 0; wait < 200; wait++) { Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); if (done()) return; await Task.Delay(20); }
            Assert.Fail("timed out");
        }
        void Press(Control control) => control.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        string Title() => All("lattice-diagram-title").OfType<TextBlock>().SingleOrDefault()?.Text ?? "";
        try
        {
            window.Show(); window.OpenChart("lattice");
            var chart = window.Chart!;
            await Until(() => All("lattice-view-diagram").Any());
            Press(All("lattice-view-diagram").Single());
            await Until(() => Title() == "全体");
            Assert.Equal(3, All("lattice-diagram-node").Count());
            var label = window.GetVisualDescendants().OfType<Border>().Single(border => AutomationProperties.GetName(border) == "読む");
            Assert.True(label.Bounds.Height > 0 && label.Bounds.Bottom <= 88);   // the fixture's line is level at y = 88
            var pill = (Border)label;
            Assert.Equal(Colors.White, ((ISolidColorBrush)pill.Background!).Color);
            Assert.Equal(LatticeLook.Ink, ((ISolidColorBrush)((TextBlock)pill.Child!).Foreground!).Color);
            Press(All("lattice-diagram-node").First());            // 工程表 opens its inside
            await Until(() => Title() == "工程表");
            Assert.True(window.GoBack());
            await Until(() => Title() == "全体");
            Assert.False(window.GoBack() && LatticeChartPage.View != "diagram");

            chart.SetView("diagram");
            await Until(() => Title() == "全体");
            chart.OpenDetail("p1/t04", morph: false);
            await Until(() => All("lattice-see-diagram").Any());
            Press(All("lattice-see-diagram").Single());
            await Until(() => Title() == "工程表");
            Assert.Contains("task=p1%2Ft04", fixture.DiagramQueries[^1]);
            Press(All("lattice-diagram-node").ElementAt(1));       // a part lists its tasks
            await Until(() => All("lattice-diagram-task").Any());
            Press(All("lattice-diagram-task").Single());
            await Until(() => chart.SelectedCard == "p1/t04");
            Assert.Empty(All("lattice-diagram-sheet"));            // only the 詳細 is left on top
            Assert.True(window.GoBack());                          // 詳細
            Assert.True(window.GoBack());                          // first diagram of the visit: back to the task's 詳細
            await Until(() => chart.SelectedCard == "p1/t04" && Title() == "全体");
        }
        finally { window.Close(); LatticeLook.Motion = motion; LatticeChartPage.View = view; }
    });
}
