using Avalonia;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Input.Platform;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.VisualTree;
using Avalonia.Threading;

namespace BellTeam.Linux;

// approval-box-extension screen-spec "Copy and quote": text inside a card button stays selectable, and a click or tap that selects nothing still presses the card.
internal sealed class CopyBlock : SelectableTextBlock
{
    private static CopyBlock? holder;   // one selection at a time, as the OS does
    private Point down; private bool armed, held; private long pressedAt;
    internal bool Touch { get; private set; }
    internal event Action? Released;
    protected override Type StyleKeyOverride => typeof(SelectableTextBlock);

    public CopyBlock() => AddHandler(HoldingEvent, (_, e) => { if (e.HoldingState != HoldingState.Started) return; held = true; SelectWord(down); Released?.Invoke(); e.Handled = true; });

    protected override void OnPointerPressed(PointerPressedEventArgs e)
    {
        if (holder != this) { holder?.ClearSelection(); holder = this; }
        down = e.GetPosition(this); Touch = e.Pointer.Type != PointerType.Mouse; armed = e.GetCurrentPoint(this).Properties.IsLeftButtonPressed; held = false; pressedAt = Environment.TickCount64;
        base.OnPointerPressed(e);
    }
    protected override void OnPointerReleased(PointerReleasedEventArgs e)
    {
        var pressed = armed; armed = false;   // the base releases the capture, which reports it lost
        base.OnPointerReleased(e);
        if (held) SelectWord(down);   // the release moves the selection end to the finger
        if (!pressed) return;
        var moved = e.GetPosition(this) - down;
        var tap = !held && SelectionStart == SelectionEnd && Math.Abs(moved.X) < 8 && Math.Abs(moved.Y) < 8 && (!Touch || Environment.TickCount64 - pressedAt < 500);
        Released?.Invoke();
        // Posted: the card's click redraws the window, which moves this block.
        if (tap && this.FindAncestorOfType<Button>() is { } button) Dispatcher.UIThread.Post(() => button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent)));
    }
    // A swipe that the scroll viewer took over is a scroll, not a selection.
    protected override void OnPointerCaptureLost(PointerCaptureLostEventArgs e)
    {
        base.OnPointerCaptureLost(e);
        if (!armed) return;
        armed = false;
        if (Touch) ClearSelection();
    }
    // The base class drops the selection here. A redraw takes the focus away from a reused block, and the コピー button takes it too.
    protected override void OnLostFocus(FocusChangedEventArgs e) { }

    private void SelectWord(Point point)
    {
        var text = Text ?? "";
        if (text.Length == 0) return;
        var at = Math.Clamp(TextLayout.HitTestPoint(point - new Point(Padding.Left, Padding.Top)).TextPosition, 0, text.Length - 1);
        var from = at; var to = at;
        while (from > 0 && char.IsLetterOrDigit(text[from - 1])) from--;
        while (to < text.Length && char.IsLetterOrDigit(text[to])) to++;
        SelectionStart = from; SelectionEnd = Math.Max(to, at + 1);
    }
}

/// <summary>A copyable block, plus the visible コピー after a touch selection.</summary>
internal sealed class CopyText : StackPanel
{
    internal CopyBlock Block { get; } = new();
    private Button? copy;

    public CopyText()
    {
        Children.Add(Block);
        Block.Released += Offer;
        Block.PropertyChanged += (_, e) => { if ((e.Property == SelectableTextBlock.SelectionStartProperty || e.Property == SelectableTextBlock.SelectionEndProperty) && Block.SelectionStart == Block.SelectionEnd) Offer(); };
        if (OperatingSystem.IsAndroid()) return;
        var item = new MenuItem { Header = LinuxStrings.MessageCard_ReplyMenu_3 };
        item.Click += (_, _) => _ = CopyAsync(this, Block.SelectedText);
        Block.ContextFlyout = new MenuFlyout { Items = { item } };
    }

    internal static async Task CopyAsync(Control from, string? text)
    {
        if (text is { Length: > 0 } && TopLevel.GetTopLevel(from)?.Clipboard is { } clipboard) await clipboard.SetTextAsync(text);
    }

    private void Offer()
    {
        var wanted = Block.Touch && Block.SelectionStart != Block.SelectionEnd;
        if (!wanted) { if (copy is not null) Children.Remove(copy); copy = null; return; }
        if (copy is not null) return;
        copy = LatticeLook.Action(LinuxStrings.MessageCard_ReplyMenu_3); copy.Focusable = false; copy.HorizontalAlignment = HorizontalAlignment.Left; copy.Margin = new Thickness(0, 4, 0, 0);
        copy.Click += (_, e) => { e.Handled = true; _ = CopyAsync(this, Block.SelectedText); };
        Children.Add(copy);
    }

    internal void Show(TextBlock look)
    {
        Block.Text = look.Text; Block.FontSize = look.FontSize; Block.FontWeight = look.FontWeight; Block.Foreground = look.Foreground; Block.TextWrapping = look.TextWrapping;
        Block.TextTrimming = look.TextTrimming; Block.MaxLines = look.MaxLines; Block.TextDecorations = look.TextDecorations; Block.LineHeight = look.LineHeight;
        Margin = look.Margin; VerticalAlignment = look.VerticalAlignment;
    }
}
