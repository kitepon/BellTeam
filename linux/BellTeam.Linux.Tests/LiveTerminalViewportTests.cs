using Avalonia.Controls;
using Avalonia.LogicalTree;
using Xunit;

namespace BellTeam.Linux;

// Aiterm sends the whole viewport: blank rows must not push the text out of the box, and a blank screen shows no box.
public sealed class LiveTerminalViewportTests
{
    [Fact]
    public void AndroidGetsAsciiStandInsForBlockElements()
    {
        Assert.Equal(".## a", LiveTerminalPanel.Drawable("\u2591\u2588\u259F a", true));
        Assert.Equal("\u2588", LiveTerminalPanel.Drawable("\u2588", false));
    }

    [Fact]
    public Task BlankRowsAreDroppedAndABlankScreenShowsNoBox() => Ui.Run(() =>
    {
        var panel = new LiveTerminalPanel((_, _) => Task.CompletedTask, _ => Task.CompletedTask);
        var box = (Border)panel.Children[0];
        var screen = panel.GetLogicalDescendants().OfType<SelectableTextBlock>().Single();
        panel.Update(new(new string('\n', 39), 120, 40, 1, true, true), true);
        Assert.Equal(LinuxStrings.GuidedAuth_StartingCli, screen.Text);
        panel.Update(new(new string('\n', 39), 120, 40, 1, false, true), false);
        Assert.False(box.IsVisible);
        panel.Update(new("\n\n  Sign in\n\n> 1" + new string('\n', 35), 120, 40, 2, true, true), true);
        Assert.True(box.IsVisible);
        Assert.Equal("  Sign in\n\n> 1", screen.Text);
        return Task.CompletedTask;
    });
}
