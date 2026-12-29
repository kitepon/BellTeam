using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Documents;
using System.Windows.Input;
using System.Windows.Media;

namespace BellTeam.App;

// approval-box-extension screen-spec "Selectable text": the TextBlock keeps the look (wrap, trimming, links); a see-through read-only TextBox over it gives the OS selection and copy.
internal sealed class SelectionLayer : TextBox
{
    private TextBlock look = new();
    private Point down;

    public SelectionLayer()
    {
        var host = new FrameworkElementFactory(typeof(ScrollViewer), "PART_ContentHost");
        host.SetValue(MarginProperty, new Thickness(-2, 0, -2, 0)); // the text box view insets its text by 2 on each side
        host.SetValue(FocusableProperty, false);
        host.SetValue(ScrollViewer.VerticalScrollBarVisibilityProperty, ScrollBarVisibility.Hidden);
        Style = new Style(typeof(TextBox)); Template = new ControlTemplate(typeof(TextBox)) { VisualTree = host };
        IsReadOnly = true; IsTabStop = false; IsUndoEnabled = false; IsInactiveSelectionHighlightEnabled = true; Foreground = Brushes.Transparent; Background = Brushes.Transparent; BorderThickness = new Thickness(0); Padding = new Thickness(0); FocusVisualStyle = null;
    }

    public static string TextOf(TextBlock block) => new TextRange(block.ContentStart, block.ContentEnd).Text;

    /// <summary>The block with this layer over it; the block's place in its parent moves to the returned panel.</summary>
    public Grid Over(TextBlock block)
    {
        (Parent as Panel)?.Children.Remove(this);
        look = block;
        if (Text != TextOf(block)) Text = TextOf(block);
        FontFamily = block.FontFamily; FontSize = block.FontSize; FontWeight = block.FontWeight; FontStyle = block.FontStyle; TextWrapping = block.TextWrapping; TextAlignment = block.TextAlignment;
        var panel = new Grid { Margin = block.Margin, HorizontalAlignment = block.HorizontalAlignment, VerticalAlignment = block.VerticalAlignment, MaxHeight = block.MaxHeight };
        block.Margin = new Thickness(0); panel.Children.Add(block); panel.Children.Add(this);
        return panel;
    }

    private Hyperlink? LinkAt(Point point)
    {
        for (var at = look.InputHitTest(TranslatePoint(point, look)) as TextElement; at is not null; at = at.Parent as TextElement) if (at is Hyperlink link) return link;
        return null;
    }
    private ButtonBase? Owner()
    {
        for (var at = VisualTreeHelper.GetParent(this); at is not null; at = VisualTreeHelper.GetParent(at)) if (at is ButtonBase button) return button;
        return null;
    }
    protected override void OnPreviewMouseLeftButtonDown(MouseButtonEventArgs e) { down = e.GetPosition(this); base.OnPreviewMouseLeftButtonDown(e); }
    protected override void OnPreviewMouseLeftButtonUp(MouseButtonEventArgs e)
    {
        base.OnPreviewMouseLeftButtonUp(e);
        var moved = e.GetPosition(this) - down;
        if (Math.Abs(moved.X) < SystemParameters.MinimumHorizontalDragDistance && Math.Abs(moved.Y) < SystemParameters.MinimumVerticalDragDistance) Tap(down);
    }
    // A click that selects nothing does what it did before the layer: it follows the link under it, or presses the card (the text box would swallow it).
    internal void Tap(Point point)
    {
        if (SelectionLength != 0) return;
        if (LinkAt(point) is { } link) { link.DoClick(); return; }
        if (Owner() is { } button) Dispatcher.BeginInvoke(() => button.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent)));
    }
    // WPF selects nothing on a touch press-and-hold (screen-spec "Selectable text"): take the word under the finger, so the menu that follows can copy it.
    protected override void OnStylusSystemGesture(StylusSystemGestureEventArgs e)
    {
        base.OnStylusSystemGesture(e);
        if (e.SystemGesture is SystemGesture.HoldEnter or SystemGesture.RightTap && SelectionLength == 0) SelectWord(GetCharacterIndexFromPoint(e.GetPosition(this), true));
    }
    // shortcut: a word is a run of one script (Japanese has no spaces), not a dictionary word; use a word breaker if the Owner wants finer words.
    internal void SelectWord(int at)
    {
        if (at < 0 || at >= Text.Length) return;
        int kind = KindOf(Text[at]), start = at, end = at + 1;
        while (start > 0 && KindOf(Text[start - 1]) == kind) start--;
        while (end < Text.Length && KindOf(Text[end]) == kind) end++;
        Select(start, end - start);
    }
    // space, punctuation, hiragana, katakana, kanji, everything else
    private static int KindOf(char c) => char.IsWhiteSpace(c) ? 0 : (int)c is >= 0x3041 and <= 0x309F ? 2 : (int)c is >= 0x30A0 and <= 0x30FF ? 3 : (int)c is >= 0x4E00 and <= 0x9FFF ? 4 : char.IsLetterOrDigit(c) ? 5 : 1;
    protected override void OnMouseMove(MouseEventArgs e) { base.OnMouseMove(e); Cursor = LinkAt(e.GetPosition(this)) is not null ? Cursors.Hand : Cursors.IBeam; }
    // The box would keep the wheel although it has nothing to scroll; the column behind it scrolls.
    protected override void OnPreviewMouseWheel(MouseWheelEventArgs e)
    {
        e.Handled = true;
        (VisualTreeHelper.GetParent(this) as UIElement)?.RaiseEvent(new MouseWheelEventArgs(e.MouseDevice, e.Timestamp, e.Delta) { RoutedEvent = MouseWheelEvent });
    }
}
