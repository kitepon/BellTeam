using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// app-contract.md 図面 tab: the tab only with chart.diagrams, drill-down and back, a part's tasks, and the visit from 「図面で見る」.
public sealed class LatticeDiagramTests
{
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
            Assert.True(Canvas.GetTop(label) + label.DesiredSize.Height <= 88);   // the fixture's line is level at y = 88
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
            Assert.True(window.GoBack());                          // 詳細
            Assert.True(window.GoBack());                          // the part's list
            Assert.True(window.GoBack());                          // first diagram of the visit: back to the task's 詳細
            await Until(() => chart.SelectedCard == "p1/t04" && Title() == "全体");
        }
        finally { window.Close(); LatticeLook.Motion = motion; LatticeChartPage.View = view; }
    });
}
