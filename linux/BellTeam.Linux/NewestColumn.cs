using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Presenters;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// a471-open-newest-linux: the newest row is the anchor of the conversation. While Following, the scroll offset is put at the end the moment the presenter learns a new extent or viewport,
// inside the layout loop that precedes the frame, so opening, a new row, a sent bubble, a refresh and an image that finished loading need no scroll command and no catch-up animation: the first frame shows the newest.
// Not Following (the reader moved up), nothing here moves the view; the scroll view's anchor (each MessageCard registers) keeps the row being read, so an older page above changes nothing on screen.
// Following ends when the reader moves the offset away from the end (wheel, key, touch, drag, quote jump) and starts again when the reader reaches the end, opens a conversation, sends, or presses 最新へ.
// An offset that changes while the layout is still changing (the anchor's shift, a clamp) is the layout's, never the reader's: only a move on a settled layout counts.
internal sealed class NewestColumn : Grid
{
    private bool following = true;
    public bool Following { get => following; private set { if (following == value) return; following = value; FollowingChanged?.Invoke(); } }
    public event Action? FollowingChanged;
    // The app itself moves the view to an older row (a quote jump): the newest is no longer the anchor.
    public void StopFollowing() => Following = false;
    // F96 "Window around a quoted row": while the drawn rows stop short of the newest one, their bottom is not the newest end.
    public MessageWindow? Rows { get; set; }
    private bool RowsBelow => Rows?.HasNewer == true;
    private bool filling;
    // The Fill rule downward: draw newer held rows while less than one screen is drawn below the view. One step per layout pass (a loop inside one would read stale sizes and draw everything).
    public async void FillBelow(ScrollViewer scroll)
    {
        if (filling || !RowsBelow) return;
        filling = true;
        try
        {
            while (true)
            {
                await Dispatcher.UIThread.InvokeAsync(() => { }, DispatcherPriority.Background);
                if (!scroll.IsEffectivelyVisible) break;
                scroll.UpdateLayout();
                if (!RowsBelow || scroll.Extent.Height - scroll.Offset.Y >= 2 * scroll.Viewport.Height) break;
                Rows!.GrowNewer();
            }
        }
        finally { filling = false; }
    }
    // Where the last quote jump put the view: that move is the app's, not a scroll speed of the reader's (the prefetch margin grows with the speed).
    public double JumpedTo { get; private set; } = double.NaN;
    // A quote tap (both shells): draw the row's window, centre the row and pulse it.
    public void Reveal(ScrollViewer scroll, MessageItem item, ReplyReference? quote)
    {
        if (Rows is null) return;
        Rows.Include(item); scroll.UpdateLayout();
        if (this.GetVisualDescendants().OfType<MessageCard>().FirstOrDefault(card => card.MessageId == item.Message.Id) is not { } card) return;
        StopFollowing();
        if (card.TranslatePoint(default, this) is not { } at) return;
        scroll.Offset = new Vector(0, Math.Max(0, at.Y - (scroll.Viewport.Height - card.Bounds.Height) / 2));
        JumpedTo = scroll.Offset.Y;
        card.Flash(quote);
        FillBelow(scroll);
    }
    private ScrollContentPresenter? presenter;
    private bool pinning, settling;
    private double lastOffset = double.NaN;

    // A request of the reader or the app to be at the newest.
    public void FollowNewest() { Following = true; Sync(false); }

    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e)
    {
        base.OnAttachedToVisualTree(e);
        presenter = this.GetVisualParent() as ScrollContentPresenter;
        if (presenter is not null) presenter.PropertyChanged += PresenterChanged;
        Sync(false);
    }
    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e)
    {
        if (presenter is not null) presenter.PropertyChanged -= PresenterChanged;
        presenter = null; lastOffset = double.NaN; base.OnDetachedFromVisualTree(e);
    }
    private void PresenterChanged(object? sender, AvaloniaPropertyChangedEventArgs e)
    {
        if (e.Property == ScrollContentPresenter.OffsetProperty) Sync(true);
        else if (e.Property == ScrollContentPresenter.ExtentProperty || e.Property == ScrollContentPresenter.ViewportProperty) Sync(false);
    }

    // Until the layout settles, an offset move is the layout's. The list also calls this when it adds or drops rows: dropping a row above the view moves the offset before the new extent is known.
    public void LayoutChanging()
    {
        if (settling) return;
        settling = true; Dispatcher.UIThread.Post(() => { settling = false; if (presenter is not null) lastOffset = presenter.Offset.Y; }, DispatcherPriority.Background);
    }

    private void Sync(bool offsetChanged)
    {
        if (pinning || presenter is null) return;
        var extent = presenter.Extent.Height; var viewport = presenter.Viewport.Height; var offset = presenter.Offset.Y;
        if (offsetChanged && !settling && !double.IsNaN(lastOffset) && Math.Abs(offset - lastOffset) > 0.5) Following = offset >= extent - viewport - 1 && !RowsBelow;
        if (!offsetChanged) LayoutChanging();
        if (Following)
        {
            var end = Math.Max(0, extent - viewport);
            if (Math.Abs(offset - end) > 0.5) { pinning = true; try { presenter.SetCurrentValue(ScrollContentPresenter.OffsetProperty, new Vector(presenter.Offset.X, end)); } finally { pinning = false; } offset = presenter.Offset.Y; }
        }
        lastOffset = offset;
    }
}
