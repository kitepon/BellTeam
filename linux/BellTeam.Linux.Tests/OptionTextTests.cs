using Avalonia.Controls;
using Avalonia.VisualTree;
using Xunit;

namespace BellTeam.Linux;

// The end of a model name tells the trial from the paid key, so the closed box must show all of it.
public sealed class OptionTextTests
{
    private const string Name = "Google AI Ultra plan / Gemini 3.5 Flash-Lite (Ultra trial quota)";

    [Fact]
    public Task TheClosedBoxShowsTheWholeName() => Ui.Run(() =>
    {
        foreach (var box in new[] { FormUi.Popup("m", [new("a", Name)], "a"), EditorFormView.Popup("m", [new("a", Name)], "a"), FormKit.Popup("m", [new("a", Name)], "a") })
        {
            var window = new Window { Width = 240, Height = 400, Content = new StackPanel { Children = { box } } }; window.Show(); window.UpdateLayout();
            var text = box.GetVisualDescendants().OfType<TextBlock>().Single(block => block.Text == Name);
            Assert.True(text.TextLayout.TextLines.Count > 1, "the name stayed on one line and is cut");
            Assert.True(text.TextLayout.TextLines.Sum(line => line.Length) >= Name.Length);
            Assert.True(text.Bounds.Width <= 240);
            window.Close();
        }
        return Task.CompletedTask;
    });
}
