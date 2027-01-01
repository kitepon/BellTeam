using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux.Tests;

public sealed class LatticeTaskListTests
{
    // A phone-wide 担当 is one vertical list with every card inside the page; a wide one keeps the board.
    [Theory]
    [InlineData(360, true)]
    [InlineData(1200, false)]
    public Task TheLanesViewIsAListOnlyWhenTheChartIsNarrow(int width, bool listed) => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("chart")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var view = LatticeChartPage.View; LatticeChartPage.View = "lanes";
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask) { MinWidth = 0, Width = width, Height = 800 };
        try
        {
            window.Show(); window.OpenChart("lattice");
            for (var wait = 0; wait < 100 && window.Chart!.Feed.Snapshot is null; wait++) await Task.Delay(20);
            window.UpdateLayout(); await Task.Delay(100); window.UpdateLayout();
            var chart = window.Chart!;
            Assert.Equal(listed, chart.List.IsAttachedToVisualTree());
            Assert.Equal(!listed, chart.Board.IsAttachedToVisualTree());
            if (!listed) return;
            var cards = chart.Feed.Snapshot!.Cards.Where(card => !card.Archived).ToList();
            foreach (var card in cards)
            {
                var row = chart.List.CardElement(card.Id)!;
                var left = Avalonia.VisualExtensions.TranslatePoint(row, default, window)!.Value.X;
                Assert.True(left >= 0 && left + row.Bounds.Width <= width, card.Id);
            }
            chart.OpenDetail(cards[0].Id);
            Assert.Equal(cards[0].Id, chart.SelectedCard);
        }
        finally { LatticeChartPage.View = view; window.Close(); }
    });

    // The 400 panel of the list takes the list's whole area, not the column the board has beside the rail: a 448 phone cut its right side.
    [Theory]
    [InlineData(360)]
    [InlineData(411)]
    [InlineData(448)]
    [InlineData(600)]
    [InlineData(740)]
    public Task TheDetailOpenedFromTheListIsWhole(int width) => Ui.Run(async () =>
    {
        var motion = LatticeLook.Motion; LatticeLook.Motion = false;
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("chart")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var view = LatticeChartPage.View; LatticeChartPage.View = "lanes";
        var window = new LatticeWindow(workspace, _ => Task.CompletedTask) { MinWidth = 0, Width = width, Height = 800 };
        try
        {
            window.Show(); window.OpenChart("lattice");
            for (var wait = 0; wait < 100 && window.Chart!.Feed.Snapshot is null; wait++) await Task.Delay(20);
            var chart = window.Chart!;
            void Settle() { for (var pass = 0; pass < 3; pass++) { window.UpdateLayout(); Dispatcher.UIThread.RunJobs(); } }
            Settle();
            chart.OpenDetail(chart.Feed.Snapshot!.Cards.First(card => !card.Archived).Id, morph: false);
            Settle();
            var panel = window.GetVisualDescendants().OfType<LatticeDetailPanel>().Single();
            void Whole()
            {
                var host = (Control)panel.GetVisualAncestors().OfType<ContentControl>().First();
                var inHost = Avalonia.VisualExtensions.TranslatePoint(panel, default, host)!.Value.X;
                var left = Avalonia.VisualExtensions.TranslatePoint(panel, default, window)!.Value.X;
                Assert.True(inHost >= 0 && inHost + panel.Bounds.Width <= host.Bounds.Width + .5 && left >= 0 && left + panel.Bounds.Width <= width + .5, $"{width}: window {left}, host {inHost} + {panel.Bounds.Width} in {host.Bounds.Width}");
            }
            Whole();
            // Switching ツリー and back with the detail open moves the panel between the two areas.
            foreach (var next in new[] { "tree", "lanes" }) { LatticeChartPage.View = next; chart.Render(); Settle(); }
            Whole();
        }
        finally { LatticeChartPage.View = view; LatticeLook.Motion = motion; window.Close(); }
    });
}
