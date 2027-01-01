using Avalonia;
using Avalonia.Controls;
using Avalonia.Media;
using Xunit;

namespace BellTeam.Linux;

// The subscription card on a 320 dp phone: no link leaves the card, and the title never breaks inside a word.
public sealed class AccountCardNarrowTests
{
    [Fact]
    public Task LinksWrapInsideTheCard() => Ui.Run(() =>
    {
        var links = new[] { "Nutzungsbedingungen", "Datenschutzerklärung", "Support" }.Select(label => SettingsUi.Capsule(label, Brushes.Transparent, Brushes.Black, 8, 12, new Thickness(0, 6))).ToArray();
        var window = new Window { Width = 240, Height = 400, Content = new StackPanel { Children = { SettingsUi.LinkRow(links) } } }; window.Show(); window.UpdateLayout();
        Assert.All(links, link => Assert.True(link.Bounds.Right <= 240, "a link runs past the edge"));
        Assert.True(links[^1].Bounds.Y > links[0].Bounds.Y);
        window.Close();
        return Task.CompletedTask;
    });

    [Theory]
    [InlineData(240, 1)]
    [InlineData(700, 0)]
    public Task TheBadgeLeavesTheTitleRoomForWholeWords(double width, int row) => Ui.Run(() =>
    {
        var head = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto") };
        var tile = new Border { Width = 36, Height = 36 };
        var title = new TextBlock { Text = "BellTeam-Abonnement", FontSize = 17, FontWeight = FontWeight.Bold, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(12, 0, 8, 0) };
        var badge = SettingsUi.Badge("Kein Abonnement", BellTeam.Core.SettingsTone.Orange);
        Grid.SetColumn(title, 1); Grid.SetColumn(badge, 2); head.Children.Add(tile); head.Children.Add(title); head.Children.Add(badge);
        SettingsUi.KeepTitleWordsWhole(head, tile, title, badge);
        var window = new Window { Width = width, Height = 400, Content = new StackPanel { Children = { head } } }; window.Show(); window.UpdateLayout(); window.UpdateLayout();
        Assert.Equal(row, Grid.GetRow(badge));
        var lines = title.TextLayout.TextLines; var start = 0;
        foreach (var line in lines.Take(lines.Count - 1)) { start += line.Length; Assert.Contains(title.Text![start - 1], " -"); }
        window.Close();
        return Task.CompletedTask;
    });
}
