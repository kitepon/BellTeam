using Avalonia.Controls;
using Xunit;

namespace BellTeam.Linux;

// A settings row: the control goes under its label when both do not fit side by side; the label is never covered.
public sealed class LabeledRowTests
{
    [Theory]
    [InlineData(214, 0, true)]     // the settings card at the narrowest window
    [InlineData(560, 0, false)]
    [InlineData(300, 110, true)]   // a picker row with a fixed label column
    [InlineData(560, 110, false)]
    [InlineData(200, 110, true)]   // narrower than the control's own minimum
    public Task TheControlNeverCoversItsLabel(double width, double labelWidth, bool under) => Ui.Run(() =>
    {
        foreach (var labeled in new Func<string, Control, double, Border>[] { EditorFormView.Labeled, FormUi.Labeled, FormKit.Labeled })
        {
            var combo = EditorFormView.Popup("p", [new("a", "a choice")], "a"); combo.MinWidth = 220;
            var row = labeled("Die Sprache, die die KI spricht", combo, labelWidth);
            var window = new Window { Width = width, Height = 300, Content = new StackPanel { Children = { row } } }; window.Show(); window.UpdateLayout();
            var panel = (Panel)row.Child!; var label = panel.Children[0];
            Assert.False(label.Bounds.Intersects(combo.Bounds), $"{label.Bounds} / {combo.Bounds}");
            Assert.Equal(under, combo.Bounds.Top >= label.Bounds.Bottom);
            Assert.True(combo.Bounds.X >= 0 && combo.Bounds.Right <= panel.Bounds.Width, $"{combo.Bounds} in {panel.Bounds}");
            Assert.True(label.Bounds.Width > 0 && label.Bounds.Right <= panel.Bounds.Width);
            window.Close();
        }
        return Task.CompletedTask;
    });
}
