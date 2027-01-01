using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.VisualTree;
using Xunit;

namespace BellTeam.Linux;

// A button label that does not fit on one line wraps and the button grows (Android, a narrow phone in German).
public sealed class ButtonWrapTests
{
    private const string Label = "Von einem verfügbaren Hauptgerät übernehmen und dieses Gerät als Eltern-Gerät starten";

    [Fact]
    public Task ALongCardTitleWraps() => Ui.Run(() =>
    {
        var line = SettingsWindow.CardTitle(SettingsIcons.Card, "Nutzung, Abrechnung und Gerätewechsel", 17);
        var window = new Window { Width = 280, Height = 400, Content = new StackPanel { Children = { line } } }; window.Show(); window.UpdateLayout();
        var text = line.GetVisualDescendants().OfType<TextBlock>().Single();
        Assert.True(text.TranslatePoint(new Point(text.Bounds.Width, 0), window)!.Value.X <= 280, "the title runs past the edge");
        Assert.True(text.TextLayout.TextLines.Count > 1);
        window.Close();
        return Task.CompletedTask;
    });

    [Theory]
    [InlineData(HorizontalAlignment.Left)]
    [InlineData(HorizontalAlignment.Stretch)]
    public Task ALongLabelWraps(HorizontalAlignment alignment) => Ui.Run(() =>
    {
        var button = SettingsUi.Capsule(Label, Brushes.White, Brushes.Black, 8, 13, new Thickness(14, 8)); button.HorizontalAlignment = alignment;
        var shortOne = SettingsUi.Capsule("OK", Brushes.White, Brushes.Black, 8, 13, new Thickness(14, 8)); shortOne.HorizontalAlignment = alignment;
        var window = new Window { Width = 280, Height = 400, Content = new StackPanel { Children = { button, shortOne } } }; window.Show(); window.UpdateLayout();
        var text = button.GetVisualDescendants().OfType<TextBlock>().Single();
        Assert.True(text.TextLayout.TextLines.Count > 1, "the label stayed on one line and is cut");
        Assert.True(text.TextLayout.TextLines.Sum(line => line.Length) >= Label.Length, "the end of the label is not laid out");
        Assert.True(button.Bounds.Width <= 280);
        Assert.True(button.Bounds.Height > shortOne.Bounds.Height);
        window.Close();
        return Task.CompletedTask;
    });
}
