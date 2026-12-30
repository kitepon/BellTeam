using Avalonia;
using Avalonia.Controls;
using Avalonia.Media;

namespace BellTeam.Linux;

public sealed class HarnessBadgeRowTests
{
    // On a phone the text beside the badge must wrap inside its column, not run under the state and the button.
    [Fact]
    public Task TheTextBesideTheBadgeWrapsInsideTheRow() => Ui.Run(() =>
    {
        var text = new TextBlock { Text = "Members currently using this account: 6", TextWrapping = TextWrapping.Wrap };
        var row = HarnessBadge.Row("claude", text);
        row.Measure(new Size(160, double.PositiveInfinity)); row.Arrange(new Rect(row.DesiredSize));
        Assert.True(text.Bounds.Right <= 160, $"text ends at {text.Bounds.Right}");
        return Task.CompletedTask;
    });
}
