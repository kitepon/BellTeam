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
}
