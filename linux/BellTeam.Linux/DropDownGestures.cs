using Avalonia.Controls;
using Avalonia.Controls.Presenters;
using Avalonia.Input;
using Avalonia.VisualTree;

namespace BellTeam.Linux;

// While a list is open, the page behind it does not scroll. The page's own recognizer picks up a swipe once the list is at its end.
// PreventGestureRecognition cannot do this: it marks the pointer, so the list would stop scrolling too.
internal static class DropDownGestures
{
    static DropDownGestures() => InputElement.ScrollGestureEvent.AddClassHandler<ScrollContentPresenter>((page, scroll) =>
    {
        if (page.GetVisualDescendants().OfType<ComboBox>().Any(box => box.IsDropDownOpen)) scroll.Handled = true;
    });

    public static void Install() { }   // the class handler is registered once, by the static constructor
}
