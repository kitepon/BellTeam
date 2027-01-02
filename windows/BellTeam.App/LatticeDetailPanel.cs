using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using BellTeam.Core;
using static BellTeam.App.LatticeLook;

namespace BellTeam.App;

/// <summary>What the 詳細 panel may do; the page does it.</summary>
internal sealed record LatticeDetailActions(Action Close, Action<string> GoTo, Action<LatticeCardRef> OpenCard, Action<string> Chat, Action<string>? Decision, Func<string, string, Task<System.Windows.Media.Imaging.BitmapSource>> Avatar, Action? ShowDiagram = null);

/// <summary>
/// 詳細 of one card (screen-spec "詳細: layout and order"): a fixed header of at most half the panel and a scrolling body. It lives as long as that card is open and owns
/// only its UI state (scroll offset, what is unfolded, the selectable texts), so a new snapshot redraws it without jumping to the top or folding what was opened.
/// </summary>
internal sealed class LatticeDetailPanel : Border
{
    private const double Wide = 400, TitleLine = 28;
    private readonly LatticeDetailActions actions;
    private readonly StackPanel header = new(), body = new();
    private readonly ScrollViewer scroll;
    private readonly HashSet<string> open = [];
    private readonly Dictionary<string, SelectableText> texts = [];
    private ScrollViewer? titleScroll;
    private TextBlock? titleText;
    public string CardId { get; }

    public LatticeDetailPanel(string cardId, LatticeDetailActions actions)
    {
        CardId = cardId; this.actions = actions;
        CornerRadius = new CornerRadius(22); Background = Brush(Colors.White, 0xFA); BorderBrush = Brush(Colors.White, 0xF0); BorderThickness = new Thickness(1);
        Effect = new System.Windows.Media.Effects.DropShadowEffect { Color = Ink, Opacity = .07, BlurRadius = 22, ShadowDepth = 6, Direction = 270 };
        VerticalAlignment = VerticalAlignment.Top;
        scroll = new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, Padding = new Thickness(20, 0, 14, 16), PanningMode = PanningMode.VerticalOnly };
        header.Margin = new Thickness(20, 16, 18, 8);
        var grid = new Grid { RowDefinitions = { new RowDefinition { Height = GridLength.Auto }, new RowDefinition() } };
        grid.Children.Add(header); Grid.SetRow(scroll, 1); grid.Children.Add(scroll); Child = grid;
    }

    /// <summary>The box: 400 wide at the right, 12 from the edges; an area under 424 is covered, 8 from the edges. The height follows the content up to the area's.</summary>
    public void Fit(double areaWidth, double areaHeight)
    {
        if (areaWidth <= 0 || areaHeight <= 0) return;
        var covers = areaWidth < Wide + 24;
        var edge = covers ? 8 : 12;
        Margin = new Thickness(edge);
        Width = covers ? Math.Max(0, areaWidth - 16) : Wide;
        MaxHeight = Math.Max(0, areaHeight - 2 * edge);
        VerticalAlignment = covers ? VerticalAlignment.Stretch : VerticalAlignment.Top;
        FitTitle();
    }
    // The header takes at most half of the panel: the clamped title gets fewer lines, down to 1; an opened title longer than that scrolls inside the header.
    private void FitTitle()
    {
        if (titleText is null || titleScroll is null || double.IsInfinity(MaxHeight)) return;
        var room = MaxHeight / 2 - 100;
        var opened = open.Contains("title");
        titleText.MaxHeight = opened ? double.PositiveInfinity : TitleLine * Math.Clamp((int)(room / TitleLine), 1, 3);
        titleText.TextTrimming = opened ? TextTrimming.None : TextTrimming.CharacterEllipsis;
        titleScroll.MaxHeight = Math.Max(TitleLine, room);
    }

    public void Draw(LatticeDetail detail, LatticeNow now, LatticeDecision? decision, bool diagram = false)
    {
        var focused = Keyboard.FocusedElement is FrameworkElement at && IsInside(at) ? at.Tag as string : null;
        header.Children.Clear(); body.Children.Clear();
        Header(detail);
        if (diagram && actions.ShowDiagram is { } look)
        {
            var button = Action(AppStrings.LatticeDiagram_Show, "", true); button.Tag = "diagram"; button.HorizontalAlignment = HorizontalAlignment.Left; button.Margin = new Thickness(0, 8, 0, 0); button.Click += (_, _) => look();
            System.Windows.Automation.AutomationProperties.SetAutomationId(button, "lattice-diagram-show"); header.Children.Add(button);
        }
        Now(detail, now, decision);
        // screen-spec L31: data retention removed them; one line instead of an empty memo.
        if (detail.Card.Stored is { } stored)
        {
            var line = Text(stored == "deleted" ? AppStrings.LatticeWindow_Stored_Deleted : AppStrings.LatticeWindow_Stored_Elsewhere, 14, Muted, null, TextWrapping.Wrap);
            line.Margin = new Thickness(0, 16, 0, 0); body.Children.Add(line);
        }
        else
        {
            if (detail.Card.DoneCondition is { Length: > 0 } done) { Heading(body, AppStrings.LatticeWindow_ShowDetail_3); Clamped(body, "done", done, 14, Ink); }
            if (detail.Card.DesignMemo is { Length: > 0 } memo) { Heading(body, AppStrings.LatticeWindow_ShowDetail_2); Clamped(body, "memo", memo, 14, Ink); }
        }
        Links(detail);
        Record(detail, decision);
        FitTitle();
        if (focused is not null && Tagged(this, focused) is { } again) Refocus(again);
    }
    // Focusing a control asks the scroll viewer to bring it into view; restoring the focus of a redraw must leave the reading place alone.
    private void Refocus(FrameworkElement again)
    {
        RequestBringIntoViewEventHandler stay = (_, e) => e.Handled = true;
        body.AddHandler(RequestBringIntoViewEvent, stay);
        again.Focus();
        body.RemoveHandler(RequestBringIntoViewEvent, stay);
    }
    private bool IsInside(DependencyObject at) { for (var node = at; node is not null; node = LogicalTreeHelper.GetParent(node) ?? VisualTreeHelper.GetParent(node)) if (ReferenceEquals(node, this)) return true; return false; }
    private static FrameworkElement? Tagged(DependencyObject root, string tag)
    {
        foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>())
        {
            if (child is FrameworkElement element && element.Tag as string == tag) return element;
            if (Tagged(child, tag) is { } found) return found;
        }
        return null;
    }

    private void Header(LatticeDetail detail)
    {
        var accent = detail.Producer is { Known: true } ? Accent(detail.Producer) : Violet;
        var head = new DockPanel();
        var close = Action("", ""); close.Tag = "close"; close.Content = Icon("\uE711", 12, Muted); close.Padding = new Thickness(8); close.Margin = new Thickness(8, 0, 0, 0); DockPanel.SetDock(close, Dock.Right); close.Click += (_, _) => actions.Close();
        System.Windows.Automation.AutomationProperties.SetName(close, AppStrings.ApprovalsWindow_DetailColumn_2); head.Children.Add(close);
        head.Children.Add(Row(StateGlyph(detail.Card.State, 18, accent), Spaced(Text(detail.Info.Badge, 13, detail.Card.State == "blocked" ? Red : MemberAccent.Ink(accent), FontWeights.SemiBold), 7)));
        header.Children.Add(head);
        titleText = Text(LatticeChart.Title(detail.Card), 21, Ink, FontWeights.Bold, TextWrapping.Wrap); titleText.LineHeight = TitleLine; titleText.LineStackingStrategy = LineStackingStrategy.BlockLineHeight;
        var title = Plain(titleText, LatticeChart.Title(detail.Card)); title.Tag = "title"; title.HorizontalContentAlignment = HorizontalAlignment.Left; title.Click += (_, _) => { if (!open.Remove("title")) open.Add("title"); FitTitle(); };
        titleScroll = new ScrollViewer { Content = title, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Margin = new Thickness(0, 8, 0, 8), Focusable = false };
        header.Children.Add(titleScroll);
        var owner = new DockPanel();
        if (detail.Producer is { CanChat: true } person)
        {
            var chat = Action(AppStrings.LatticeWindow_RenderWaits_4, ""); chat.Tag = "chat"; chat.Margin = new Thickness(8, 0, 0, 0); DockPanel.SetDock(chat, Dock.Right); chat.Click += (_, _) => actions.Chat(person.BotId); owner.Children.Add(chat);
        }
        owner.Children.Add(Row(new LatticeAvatar(detail.Producer, 26, actions.Avatar), Spaced(Text(LatticeChart.NameOf(detail.Producer), 14, Ink, FontWeights.SemiBold), 8)));
        header.Children.Add(owner);
    }

    private void Now(LatticeDetail detail, LatticeNow now, LatticeDecision? decision)
    {
        var finished = detail.Card.State is "done" or "retired";
        var stack = new StackPanel();
        stack.Children.Add(Text(LatticeDetailText.Now, 11.5, Muted, FontWeights.SemiBold));
        var headline = Text(now.Headline, 15, now.Alert ? Red : Ink, FontWeights.Bold, TextWrapping.Wrap); headline.Margin = new Thickness(0, 2, 0, 0); stack.Children.Add(headline);
        if (now.Time.Length > 0) stack.Children.Add(Text(now.Time, 12.5, Muted));
        if (!finished)
        {
            if (now.BlockedReason.Length > 0) Clamped(stack, "blocked", now.BlockedReason, 14, Ink);
            if (decision is not null) Decision(stack, decision);
            Some(stack, "previous", now.Previous, LinkRow);
            Some(stack, "connections", now.Connections, ConnectionRow);
            foreach (var row in now.Priority) { var line = Text(row.Mark, 12, Muted, null, TextWrapping.Wrap); line.Margin = new Thickness(0, 8, 0, 0); stack.Children.Add(line); }
        }
        var card = new Border { Child = stack, CornerRadius = new CornerRadius(16), Padding = new Thickness(12, 10, 10, 10), Background = Brush(now.Alert ? Red : Violet, 0x12) };
        System.Windows.Automation.AutomationProperties.SetAutomationId(card, "lattice-now");
        body.Children.Add(card);
    }
    // The first 3 rows, then 「ほか N 件」 which unfolds the rest.
    private void Some<T>(Panel into, string key, IReadOnlyList<T> rows, Func<T, FrameworkElement> row)
    {
        if (rows.Count == 0) return;
        var all = open.Contains(key);
        var list = new StackPanel { Margin = new Thickness(0, 8, 0, 0) };
        foreach (var item in all ? rows : rows.Take(3)) list.Children.Add(row(item));
        if (!all && rows.Count > 3)
        {
            var more = Action(LatticeDetailText.More(rows.Count - 3), ""); more.Tag = "more:" + key; more.HorizontalAlignment = HorizontalAlignment.Left;
            more.Click += (_, _) => { open.Add(key); list.Children.Remove(more); foreach (var item in rows.Skip(3)) list.Children.Add(row(item)); };
            list.Children.Add(more);
        }
        into.Children.Add(list);
    }
    // The id never shows. 決裁を開く opens the 決裁箱 window on that decision (screen-spec "詳細 | 決裁を開く").
    private void Decision(Panel into, LatticeDecision decision)
    {
        Heading(into, AppStrings.LatticeWindow_ShowDetail_4);
        var state = LatticeChart.DecisionStates[decision.Status];
        Selectable(into, "decision", decision.Title.Length > 0 ? AppStrings.LatticeWindow_ShowDetail_5(decision.Title, state) : state, 14, Ink);
        if (actions.Decision is not { } show) return;
        var button = Action(AppStrings.LatticeWindow_ShowDetail_6, "", true); button.Tag = "decision-open"; button.HorizontalAlignment = HorizontalAlignment.Left; button.Margin = new Thickness(0, 8, 0, 0); button.Click += (_, _) => show(decision.DecisionId);
        System.Windows.Automation.AutomationProperties.SetAutomationId(button, "lattice-decision-open"); into.Children.Add(button);
    }

    private void Links(LatticeDetail detail)
    {
        var waiters = detail.Waiting ?? [];
        var next = detail.Next.Count + waiters.Count;
        if (detail.Previous.Count == 0 && next == 0) return;
        var inside = new StackPanel();
        if (detail.Previous.Count > 0) { Heading(inside, AppStrings.ApprovalsWindow_LinksColumn_5); foreach (var link in detail.Previous) inside.Children.Add(LinkRow(link)); }
        if (next > 0)
        {
            Heading(inside, AppStrings.ApprovalsWindow_LinksColumn_8);
            foreach (var link in detail.Next) inside.Children.Add(LinkRow(link));
            // 次の工程 of other charts (Tronie 2026-11-28): after the same-chart successors, no line and no chip; a tap opens that chart at that card.
            foreach (var waiter in waiters) inside.Children.Add(WaiterRow(waiter));
        }
        var fold = new Expander { Header = LatticeDetailText.Links(detail.Previous.Count, next), Content = inside, IsExpanded = open.Contains("links"), Margin = new Thickness(0, 16, 0, 0), Foreground = Brush(Ink), FontWeight = FontWeights.SemiBold, Tag = "links" };
        fold.Expanded += (_, _) => open.Add("links"); fold.Collapsed += (_, _) => open.Remove("links");
        System.Windows.Automation.AutomationProperties.SetAutomationId(fold, "lattice-links");
        inside.SetValue(System.Windows.Documents.TextElement.FontWeightProperty, FontWeights.Normal);
        body.Children.Add(fold);
    }

    private void Record(LatticeDetail detail, LatticeDecision? decision)
    {
        var finished = detail.Card.State is "done" or "retired";
        var lines = new List<string>();
        if (detail.Card.StartedAt is not null) lines.Add(detail.StartedText);
        if (finished && detail.Card.DoneAt is { } at) lines.Add(LatticeDetailText.Finished(LatticeChart.FormatJst(at)));
        if (lines.Count == 0 && !(finished && decision is not null)) return;
        Heading(body, LatticeDetailText.Record);
        foreach (var line in lines) body.Children.Add(Text(line, 12.5, Muted));
        if (finished && decision is not null) Decision(body, decision);
    }

    private static void Heading(Panel into, string text) { var label = Text(text, 12, Muted, FontWeights.SemiBold); label.Margin = new Thickness(0, 16, 0, 6); into.Children.Add(label); }

    // Markdown shown as plain text (screen-spec: designMemo as plain text). The same text keeps its box, so the reader's selection survives a redraw.
    private SelectableText Selectable(Panel into, string key, string text, double size, Color color)
    {
        if (!texts.TryGetValue(key, out var box) || box.Text != text)
            texts[key] = box = new SelectableText { Text = text, Style = Application.Current?.TryFindResource("SelectableBody") as Style, FontSize = size, Foreground = Brush(color), TextWrapping = TextWrapping.Wrap, IsReadOnly = true, BorderThickness = new Thickness(0), Background = Brushes.Transparent, Padding = new Thickness(0), Tag = "text:" + key };
        (box.Parent as Panel)?.Children.Remove(box);
        into.Children.Add(box);
        return box;
    }
    // Clamped at 6 lines; すべて表示 shows only when the text is actually longer.
    private void Clamped(Panel into, string key, string text, double size, Color color)
    {
        var box = Selectable(into, key, text, size, color);
        var toggle = Action("", ""); toggle.Tag = "all:" + key; toggle.HorizontalAlignment = HorizontalAlignment.Left; toggle.Margin = new Thickness(0, 4, 0, 0);
        void Show()
        {
            var all = open.Contains(key);
            box.MaxHeight = all ? double.PositiveInfinity : Math.Ceiling(box.FontFamily.LineSpacing * box.FontSize * 6);   // not MaxLines: a TextBox does not give its height back when MaxLines is lifted
            if (!all) box.ScrollToHome();
            toggle.Content = all ? LatticeDetailText.Fold : LatticeDetailText.ShowAll;
            toggle.Visibility = all || Math.Max(box.LineCount, text.Count(c => c == '\n') + 1) > 6 ? Visibility.Visible : Visibility.Collapsed;
        }
        toggle.Click += (_, _) => { if (!open.Remove(key)) open.Add(key); Show(); };
        box.Resized = Show; Show();
        into.Children.Add(toggle);
    }

    private FrameworkElement LinkRow(LatticeLink link)
    {
        var lines = new StackPanel { Children = { Text(link.Title, 13.5, Ink, FontWeights.SemiBold), Text(AppStrings.LatticeWindow_Links_2(LatticeChart.NameOf(link.Producer), link.StateText), 11.5, Muted) } };
        var button = RowButton(StateGlyph(link.State, 15, link.Producer is { Known: true } ? Accent(link.Producer) : Violet), lines, AppStrings.LatticeWindow_Links_3(link.Title, LatticeChart.StateInfo(link.State).Badge, LatticeChart.NameOf(link.Producer)));
        button.Tag = "link:" + link.Id; button.Click += (_, _) => actions.GoTo(link.Id);
        return button;
    }
    private FrameworkElement WaiterRow(LatticeWaiter waiter)
    {
        var lines = new StackPanel { Children = { Text(waiter.Title, 13.5, Ink, FontWeights.SemiBold), Text(waiter.Chart, 11.5, Muted), Text(AppStrings.LatticeWindow_Links_2(LatticeChart.NameOf(waiter.Producer), waiter.StateText), 11.5, Muted) } };
        if (waiter.Reason.Length > 0) lines.Children.Add(Text(waiter.Reason, 11.5, Muted, null, TextWrapping.Wrap));
        var button = RowButton(StateGlyph(waiter.State.Length > 0 ? waiter.State : "pending", 15, waiter.Producer is { Known: true } ? Accent(waiter.Producer) : Violet), lines, waiter.Label);
        button.Tag = "waiter:" + waiter.External.ProjectId + "/" + waiter.External.CardId; button.Click += (_, _) => actions.OpenCard(waiter.External);
        System.Windows.Automation.AutomationProperties.SetAutomationId(button, "lattice-waiter");
        return button;
    }
    // One open 接続 in the 接続 panel's words; a task of another chart opens that chart at that card, a schedule has nothing to open.
    private FrameworkElement ConnectionRow(LatticeConnectionRow row)
    {
        var lines = new StackPanel { Children = { Text(row.Mark, 11.5, Muted, null, TextWrapping.Wrap) } };
        if (row.Kind == "task")
        {
            lines.Children.Add(Text(row.Title, 13.5, Ink, FontWeights.SemiBold, TextWrapping.Wrap));
            if (row.Chart is { } chart) lines.Children.Add(Text(chart, 11.5, Muted));
            lines.Children.Add(Text(AppStrings.LatticeWindow_Links_2(LatticeChart.NameOf(row.Producer), row.StateText), 11.5, row.Emphasized ? Red : Muted, null, TextWrapping.Wrap));
        }
        if (row.Reason.Length > 0) { var reason = Text(row.Reason, 11.5, Muted, null, TextWrapping.Wrap); reason.LineHeight = 16; reason.LineStackingStrategy = LineStackingStrategy.BlockLineHeight; reason.MaxHeight = 32; reason.TextTrimming = TextTrimming.CharacterEllipsis; lines.Children.Add(reason); }
        if (row.External is not { } external) return Framed(lines);
        var button = RowButton(null, lines, row.Label);
        button.Tag = "connection:" + row.Key; button.Click += (_, _) => actions.OpenCard(external);
        System.Windows.Automation.AutomationProperties.SetAutomationId(button, "lattice-connection");
        return button;
    }
    private static Border Framed(UIElement child) => new() { Child = child, CornerRadius = new CornerRadius(12), Padding = new Thickness(10, 8, 10, 8), Margin = new Thickness(0, 0, 0, 6), Background = Brush(Colors.White, 0xB0), BorderBrush = Brush(LatticeLook.Line), BorderThickness = new Thickness(1) };
    private static Button RowButton(FrameworkElement? glyph, UIElement lines, string name)
    {
        var row = new DockPanel();
        if (glyph is not null) { glyph.Margin = new Thickness(0, 0, 10, 0); DockPanel.SetDock(glyph, Dock.Left); row.Children.Add(glyph); }
        var arrow = Icon("\uE76C", 11, Muted); DockPanel.SetDock(arrow, Dock.Right); row.Children.Add(arrow);
        row.Children.Add(lines);
        var button = Plain(Framed(row), name); button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        return button;
    }

    /// <summary>A read-only selectable text that leaves the wheel to the column behind it: a TextBox keeps the wheel even with nothing to scroll, so a long memo could not be scrolled past.</summary>
    internal sealed class SelectableText : TextBox
    {
        public Action? Resized;
        protected override void OnRenderSizeChanged(SizeChangedInfo sizeInfo) { base.OnRenderSizeChanged(sizeInfo); if (sizeInfo.WidthChanged) Dispatcher.BeginInvoke(() => Resized?.Invoke()); }
        protected override void OnPreviewMouseWheel(MouseWheelEventArgs e)
        {
            e.Handled = true;
            (VisualTreeHelper.GetParent(this) as UIElement)?.RaiseEvent(new MouseWheelEventArgs(e.MouseDevice, e.Timestamp, e.Delta) { RoutedEvent = MouseWheelEvent });
        }
    }
}
