using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Presenters;
using Avalonia.Input;
using Avalonia.Threading;
using Avalonia.VisualTree;
using Xunit;

namespace BellTeam.Linux;

// A swipe past the end of an open list must not scroll the page behind it, and the list itself must still scroll.
public sealed class DropDownScrollTests
{
    [Fact]
    public Task ThePageBehindAnOpenListDoesNotScroll() => Ui.Run(() =>
    {
        DropDownGestures.Install();
        var combo = EditorFormView.Popup("p", Enumerable.Range(0, 44).Select(i => new FormOption(i.ToString(), "language " + i)), "0");
        var page = new ScrollViewer { Content = new StackPanel { Children = { combo, new Border { Height = 2000 } } } };
        var window = new Window { Width = 360, Height = 640, Content = page }; window.Show(); window.UpdateLayout();
        var behind = (ScrollContentPresenter)page.Presenter!;
        // What a swipe raises on the area it scrolls.
        void Swipe(ScrollContentPresenter area) { area.RaiseEvent(new ScrollGestureEventArgs(ScrollGestureEventArgs.GetNextFreeId(), new Vector(0, 100))); Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); }
        combo.IsDropDownOpen = true; Dispatcher.UIThread.RunJobs(); window.UpdateLayout();
        var list = ((Control)combo.ContainerFromIndex(1)!).GetVisualAncestors().OfType<ScrollContentPresenter>().First();
        Swipe(list); Swipe(behind);
        Assert.True(list.Offset.Y > 0);
        Assert.Equal(0, page.Offset.Y);
        combo.IsDropDownOpen = false; Dispatcher.UIThread.RunJobs(); window.UpdateLayout();
        Swipe(behind);
        Assert.True(page.Offset.Y > 0);
        window.Close();
        return Task.CompletedTask;
    });
}
