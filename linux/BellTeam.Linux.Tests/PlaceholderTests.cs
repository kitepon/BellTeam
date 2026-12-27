using Avalonia.Controls;
using Avalonia.Media;
using Avalonia.Threading;
using Avalonia.VisualTree;

namespace BellTeam.Linux;

public sealed class PlaceholderTests
{
    // F11/F14: Fluent halves every placeholder; the theme shows it in full, in a colour that passes 4.5:1.
    [Theory]
    [InlineData("")]
    [InlineData("bare")]
    [InlineData("code")]
    public Task PlaceholderIsNotFaded(string kind) => Ui.Run(async () =>
    {
        var box = new TextBox { PlaceholderText = "hint" };
        if (kind.Length != 0) box.Classes.Add(kind);
        var window = new Window { Content = box };
        window.Show(); Dispatcher.UIThread.RunJobs(); await Task.Yield();
        var hint = box.GetVisualDescendants().OfType<TextBlock>().Single(text => text.Name == "PART_Placeholder");
        Assert.Equal(1, hint.Opacity);
        Assert.Equal(Color.Parse("#5F6479"), Assert.IsAssignableFrom<ISolidColorBrush>(hint.Foreground).Color);
        window.Close();
    });
}
