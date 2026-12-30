using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;

namespace BellTeam.Linux;

// F5: the list draws only the newest rows until the reader scrolls up. A test that needs a long drawn list reads back the way a reader does, then returns to the newest.
internal static class RowWindowReading
{
    // pause: over half a second between moves leaves no scroll speed, so reading back asks the server for nothing more than the rows need.
    public static async Task Deepen(Window window, int cards, int pause = 10)
    {
        var scroll = window.GetVisualDescendants().OfType<ScrollViewer>().First(candidate => AutomationProperties.GetName(candidate) == "会話");
        for (var round = 0; round < 200 && scroll.GetVisualDescendants().OfType<MessageCard>().Count() < cards; round++)
        {
            scroll.Offset = new Vector(0, scroll.Viewport.Height / 2 + round % 2);
            Dispatcher.UIThread.RunJobs(); await Task.Delay(pause); Dispatcher.UIThread.RunJobs();
        }
        Assert.True(scroll.GetVisualDescendants().OfType<MessageCard>().Count() >= cards, "reading up drew the rows");
        scroll.Offset = new Vector(0, scroll.Extent.Height);
        for (var round = 0; round < 10; round++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(20); }
    }
}
