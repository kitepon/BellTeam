using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.LogicalTree;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.VisualTree;
using BellTeam.Core;
using static BellTeam.Linux.LatticeLook;

namespace BellTeam.Linux;

/// <summary>What the 詳細 panel may do; the chart does it.</summary>
internal sealed record LatticeDetailActions(Action Close, Action<string> GoTo, Action<LatticeCardRef> OpenCard, Action<string> Chat, Action<string>? Decision, Func<string, string, Task<Bitmap>> Avatar, Action<string>? Diagram = null);

/// <summary>
/// 詳細 of one card (lattice screen-spec "詳細: layout and order"): a fixed header of at most half the panel and a scrolling body. It lives as long as that card is open and owns
/// only its UI state (scroll offset, what is unfolded, the selectable texts), so a new snapshot redraws it without jumping to the top or folding what was opened.
/// </summary>
internal sealed class LatticeDetailPanel : Border
{
    internal const double Wide = 400, Tall = 340;
    private const double TitleLine = 28;
    private readonly LatticeDetailActions actions;
    private readonly StackPanel header = new() { Margin = new Thickness(20, 16, 18, 8) }, body = new() { Margin = new Thickness(20, 0, 18, 16) };
    private readonly HashSet<string> open = [];
    private readonly Dictionary<string, CopyText> texts = [];
    private ScrollViewer? titleScroll;
    private TextBlock? titleText;
    public string CardId { get; }

    public LatticeDetailPanel(string cardId, LatticeDetailActions actions)
    {
        CardId = cardId; this.actions = actions;
        CornerRadius = new CornerRadius(22); Background = Brush(Colors.White, 0xFA); BorderBrush = Brush(Colors.White, 0xF0); BorderThickness = new Thickness(1);
        BoxShadow = new BoxShadows(new BoxShadow { OffsetY = 6, Blur = 22, Color = Color.FromArgb(18, Ink.R, Ink.G, Ink.B) });
        var scroll = new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
        var grid = new Grid { RowDefinitions = new RowDefinitions("Auto,*"), Children = { header, scroll } };
        Grid.SetRow(scroll, 1); Child = grid;
    }

    /// <summary>The box: 400 wide at the right, 12 from the edges; an area under 424 is covered, 8 from the edges. The height follows the content up to the area's.</summary>
    public void Fit(Size area)
    {
        if (area.Width <= 0 || area.Height <= 0) return;
        var covers = area.Width < Wide + 24;
        var edge = covers ? 8 : 12;
        Margin = new Thickness(edge);
        Width = covers ? Math.Max(0, area.Width - 16) : Wide;
        MaxHeight = Math.Max(0, area.Height - 2 * edge);
        VerticalAlignment = covers ? VerticalAlignment.Stretch : VerticalAlignment.Top;
        FitTitle();
    }
    // The header takes at most half of the panel: the clamped title gets fewer lines, down to 1; an opened title longer than that scrolls inside the header.
    private void FitTitle()
    {
        if (titleText is null || titleScroll is null || double.IsInfinity(MaxHeight)) return;
        var room = MaxHeight / 2 - 100;
        titleText.MaxLines = open.Contains("title") ? 0 : Math.Clamp((int)(room / TitleLine), 1, 3);
        titleScroll.MaxHeight = Math.Max(TitleLine, room);
    }

    public void Draw(LatticeDetail detail, LatticeNow now, LatticeDecision? decision)
    {
        var focused = TopLevel.GetTopLevel(this)?.FocusManager?.GetFocusedElement() is Control at && this.IsVisualAncestorOf(at) ? at.Tag as string : null;
        header.Children.Clear(); body.Children.Clear();
        Header(detail);
        Now(detail, now, decision);
        if (detail.Card.Diagram && actions.Diagram is { } see)
        {
            var button = Action(LinuxStrings.Diagram_SeeInDiagram, ForwardGlyph); button.Tag = "diagram"; button.HorizontalAlignment = HorizontalAlignment.Left; button.Margin = new Thickness(0, 12, 0, 0); button.Click += (_, _) => see(CardId);
            AutomationProperties.SetAutomationId(button, "lattice-see-diagram"); body.Children.Add(button);
        }
        // screen-spec "Stored cards (L31)": retention removed the memo and done condition, one line says where they went.
        if (detail.Card.Stored is { } stored) body.Children.Add(new Border { Margin = new Thickness(0, 12, 0, 0), Child = Text(stored == "deleted" ? LinuxStrings.LatticeWindow_StoredDeleted : LinuxStrings.LatticeWindow_StoredElsewhere, 13, Muted, wrap: true) });
        if (detail.Card.DoneCondition is { Length: > 0 } done) { Heading(body, LinuxStrings.LatticeWindow_ShowDetail_3); Clamped(body, "done", done); }
        if (detail.Card.DesignMemo is { Length: > 0 } memo) { Heading(body, LinuxStrings.LatticeWindow_ShowDetail_2); Clamped(body, "memo", memo); }
        Links(detail);
        Record(detail, decision);
        FitTitle();
        if (focused is not null && this.GetLogicalDescendants().OfType<Control>().FirstOrDefault(control => control.Tag as string == focused) is { } again) Refocus(again);
    }
    // Focusing a control asks the scroll viewer to bring it into view; restoring the focus of a redraw must leave the reading place alone.
    private void Refocus(Control again)
    {
        EventHandler<RequestBringIntoViewEventArgs> stay = (_, e) => e.Handled = true;
        body.AddHandler(RequestBringIntoViewEvent, stay);
        again.Focus();
        body.RemoveHandler(RequestBringIntoViewEvent, stay);
    }

    private void Header(LatticeDetail detail)
    {
        var accent = detail.Producer is { Known: true } ? Accent(detail.Producer) : Violet;
        var head = new DockPanel();
        var close = Action(""); close.Tag = "close"; close.Content = CloseIcon(14, Violet); close.Padding = new Thickness(8); close.Margin = new Thickness(8, 0, 0, 0); DockPanel.SetDock(close, Dock.Right); close.Click += (_, _) => actions.Close();
        AutomationProperties.SetName(close, LinuxStrings.LatticeWindow_ShowDetail_1); head.Children.Add(close);
        head.Children.Add(Row(StateGlyph(detail.Card.State, 18, accent), Spaced(Text(detail.Info.Badge, 13, detail.Card.State == "blocked" ? Red : BellColors.Readable(accent), FontWeight.SemiBold), 7)));
        header.Children.Add(head);
        titleText = Text(LatticeChart.Title(detail.Card), 21, Ink, FontWeight.Bold, wrap: true); titleText.LineHeight = TitleLine; titleText.TextTrimming = TextTrimming.CharacterEllipsis;
        var title = Plain(titleText, LatticeChart.Title(detail.Card)); title.Tag = "title"; title.HorizontalContentAlignment = HorizontalAlignment.Left; title.Click += (_, _) => { if (!open.Remove("title")) open.Add("title"); FitTitle(); };
        titleScroll = new ScrollViewer { Content = title, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, Margin = new Thickness(0, 8, 0, 8) };
        header.Children.Add(titleScroll);
        var owner = new DockPanel();
        if (detail.Producer is { CanChat: true } person)
        {
            var chat = Action(LinuxStrings.LatticeWindow_RenderWaits_5, ChatGlyph); chat.Tag = "chat"; chat.Margin = new Thickness(8, 0, 0, 0); DockPanel.SetDock(chat, Dock.Right); chat.Click += (_, _) => actions.Chat(person.BotId); owner.Children.Add(chat);
        }
        var face = new LatticeAvatar(detail.Producer, 26, actions.Avatar); DockPanel.SetDock(face, Dock.Left); owner.Children.Add(face);
        var name = Spaced(Text(LatticeChart.NameOf(detail.Producer), 14, Ink, FontWeight.SemiBold), 8); name.TextTrimming = TextTrimming.CharacterEllipsis; name.VerticalAlignment = VerticalAlignment.Center;
        owner.Children.Add(name);
        header.Children.Add(owner);
    }

    private void Now(LatticeDetail detail, LatticeNow now, LatticeDecision? decision)
    {
        var finished = detail.Card.State is "done" or "retired";
        var stack = new StackPanel();
        stack.Children.Add(Text(LatticeDetailText.Now, 11.5, Muted, FontWeight.SemiBold));
        var headline = Text(now.Headline, 15, now.Alert ? Red : Ink, FontWeight.Bold, wrap: true); headline.Margin = new Thickness(0, 2, 0, 0); stack.Children.Add(headline);
        if (now.Time.Length > 0) stack.Children.Add(Text(now.Time, 12.5, Muted));
        if (!finished)
        {
            if (now.BlockedReason.Length > 0) Clamped(stack, "blocked", now.BlockedReason);
            if (decision is not null) Decision(stack, decision);
            Some(stack, "previous", now.Previous, LinkRow);
            Some(stack, "connections", now.Connections, ConnectionRow);
            foreach (var row in now.Priority) { var line = Text(row.Mark, 12, Muted, wrap: true); line.Margin = new Thickness(0, 8, 0, 0); stack.Children.Add(line); }
        }
        var card = new Border { Child = stack, CornerRadius = new CornerRadius(16), Padding = new Thickness(12, 10, 10, 10), Background = Brush(now.Alert ? Red : Violet, 0x12) };
        AutomationProperties.SetAutomationId(card, "lattice-now");
        body.Children.Add(card);
    }
    // The first 3 rows, then 「ほか N 件」 which unfolds the rest.
    private void Some<T>(Panel into, string key, IReadOnlyList<T> rows, Func<T, Control> row)
    {
        if (rows.Count == 0) return;
        var all = open.Contains(key);
        var list = new StackPanel { Margin = new Thickness(0, 8, 0, 0) };
        foreach (var item in all ? rows : rows.Take(3)) list.Children.Add(row(item));
        if (!all && rows.Count > 3)
        {
            var more = Action(LatticeDetailText.More(rows.Count - 3)); more.Tag = "more:" + key; more.HorizontalAlignment = HorizontalAlignment.Left;
            more.Click += (_, _) => { open.Add(key); list.Children.Remove(more); foreach (var item in rows.Skip(3)) list.Children.Add(row(item)); };
            list.Children.Add(more);
        }
        into.Children.Add(list);
    }
    // The id never shows. 決裁を開く opens the 決裁箱 screen on that decision.
    private void Decision(Panel into, LatticeDecision decision)
    {
        Heading(into, LinuxStrings.LatticeWindow_ShowDetail_4);
        var state = LatticeChart.DecisionStates[decision.Status];
        into.Children.Add(Selectable("decision", string.IsNullOrEmpty(decision.Title) ? state : LinuxStrings.LatticeWindow_ShowDetail_5(decision.Title, state)));   // by-task loses the title at the /v1 close
        if (actions.Decision is not { } show) return;
        var button = Action(LinuxStrings.LatticeWindow_ShowDetail_6, ForwardGlyph); button.Tag = "decision-open"; button.HorizontalAlignment = HorizontalAlignment.Left; button.Margin = new Thickness(0, 8, 0, 0); button.Click += (_, _) => show(decision.DecisionId);
        into.Children.Add(button);
    }

    private void Links(LatticeDetail detail)
    {
        var waiters = detail.Waiting ?? [];
        var next = detail.Next.Count + waiters.Count;
        if (detail.Previous.Count == 0 && next == 0) return;
        var inside = new StackPanel();
        if (detail.Previous.Count > 0) { Heading(inside, LinuxStrings.LatticeWindow_ShowDetail_7); foreach (var link in detail.Previous) inside.Children.Add(LinkRow(link)); }
        if (next > 0)
        {
            Heading(inside, LinuxStrings.LatticeWindow_ShowDetail_8);
            foreach (var link in detail.Next) inside.Children.Add(LinkRow(link));
            // 次の工程 of other charts: after the same-chart successors; a tap opens that chart at that card.
            foreach (var waiter in waiters) inside.Children.Add(WaiterRow(waiter));
        }
        var fold = new Expander { Header = LatticeDetailText.Links(detail.Previous.Count, next), Content = inside, IsExpanded = open.Contains("links"), Margin = new Thickness(0, 16, 0, 0), HorizontalAlignment = HorizontalAlignment.Stretch, Tag = "links" };
        fold.PropertyChanged += (_, e) => { if (e.Property == Expander.IsExpandedProperty) { if (fold.IsExpanded) open.Add("links"); else open.Remove("links"); } };
        AutomationProperties.SetAutomationId(fold, "lattice-links");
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

    private static void Heading(Panel into, string text) { var label = Text(text, 12, Muted, FontWeight.SemiBold); label.Margin = new Thickness(0, 16, 0, 6); into.Children.Add(label); }

    // Markdown shown as plain text. The same text keeps its control, so the reader's selection survives a redraw.
    private CopyText Selectable(string key, string text)
    {
        if (!texts.TryGetValue(key, out var box) || box.Block.Text != text) texts[key] = box = new CopyText { Block = { Text = text, FontSize = 14, Foreground = Brush(Ink), TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.CharacterEllipsis } };
        (box.Parent as Panel)?.Children.Remove(box);
        return box;
    }
    // Clamped at 6 lines; すべて表示 shows only when the text is actually longer.
    private void Clamped(Panel into, string key, string text)
    {
        var box = Selectable(key, text);
        var toggle = Action(""); toggle.Tag = "all:" + key; toggle.HorizontalAlignment = HorizontalAlignment.Left; toggle.Margin = new Thickness(0, 4, 0, 0);
        void Show()
        {
            var all = open.Contains(key);
            box.Block.MaxLines = all ? 0 : 6;
            toggle.Content = all ? LatticeDetailText.Fold : LatticeDetailText.ShowAll;
            AutomationProperties.SetName(toggle, (string)toggle.Content);
            toggle.IsVisible = all || Longer(box.Block);
        }
        toggle.Click += (_, _) => { if (!open.Remove(key)) open.Add(key); Show(); };
        box.SizeChanged += (_, e) => { if (e.WidthChanged) Show(); };
        Show();
        into.Children.Add(box); into.Children.Add(toggle);
    }
    private static bool Longer(TextBlock block)
    {
        if ((block.Text ?? "").Count(c => c == '\n') >= 6) return true;
        if (block.Bounds.Width <= 0) return false;
        double Height(string? text) { var probe = new TextBlock { Text = text, FontSize = block.FontSize, FontFamily = block.FontFamily, TextWrapping = TextWrapping.Wrap }; probe.Measure(new Size(block.Bounds.Width, double.PositiveInfinity)); return probe.DesiredSize.Height; }
        return Height(block.Text) > Height("a\na\na\na\na\na") + 1;
    }

    private Control LinkRow(LatticeLink link)
    {
        var lines = new StackPanel { Children = { Text(link.Title, 13.5, Ink, FontWeight.SemiBold), Text(LinuxStrings.LatticeWindow_Links_2(LatticeChart.NameOf(link.Producer), link.StateText), 11.5, Muted) } };
        var button = RowButton(StateGlyph(link.State, 15, link.Producer is { Known: true } ? Accent(link.Producer) : Violet), lines, LinuxStrings.LatticeWindow_Links_3(link.Title, LatticeChart.StateInfo(link.State).Badge, LatticeChart.NameOf(link.Producer)));
        button.Tag = "link:" + link.Id; button.Click += (_, _) => actions.GoTo(link.Id);
        return button;
    }
    private Control WaiterRow(LatticeWaiter waiter)
    {
        var lines = new StackPanel { Children = { Text(waiter.Title, 13.5, Ink, FontWeight.SemiBold), Text(waiter.Chart, 11.5, Muted), Text(LinuxStrings.LatticeWindow_Links_2(LatticeChart.NameOf(waiter.Producer), waiter.StateText), 11.5, Muted) } };
        if (waiter.Reason.Length > 0) lines.Children.Add(Text(waiter.Reason, 11.5, Muted, wrap: true));
        var button = RowButton(StateGlyph(waiter.State.Length > 0 ? waiter.State : "pending", 15, waiter.Producer is { Known: true } ? Accent(waiter.Producer) : Violet), lines, waiter.Label);
        button.Tag = "waiter:" + waiter.External.ProjectId + "/" + waiter.External.CardId; button.Click += (_, _) => actions.OpenCard(waiter.External);
        AutomationProperties.SetAutomationId(button, "lattice-waiter");
        return button;
    }
    // One open 接続 in the 接続 panel's words; a task of another chart opens that chart at that card, a schedule has nothing to open.
    private Control ConnectionRow(LatticeConnectionRow row)
    {
        var lines = new StackPanel { Children = { Text(row.Mark, 11.5, Muted, wrap: true) } };
        if (row.Kind == "task")
        {
            lines.Children.Add(Text(row.Title, 13.5, Ink, FontWeight.SemiBold, wrap: true));
            if (row.Chart is { } chart) lines.Children.Add(Text(chart, 11.5, Muted));
            lines.Children.Add(Text(LinuxStrings.LatticeWindow_Links_2(LatticeChart.NameOf(row.Producer), row.StateText), 11.5, row.Emphasized ? Red : Muted, wrap: true));
        }
        if (row.Reason.Length > 0) { var reason = Text(row.Reason, 11.5, Muted, wrap: true); reason.MaxLines = 2; reason.TextTrimming = TextTrimming.CharacterEllipsis; lines.Children.Add(reason); }
        if (row.External is not { } external) return Framed(lines);
        var button = RowButton(null, lines, row.Label);
        button.Tag = "connection:" + row.Key; button.Click += (_, _) => actions.OpenCard(external);
        AutomationProperties.SetAutomationId(button, "lattice-connection");
        return button;
    }
    private static Border Framed(Control child) => new() { Child = child, CornerRadius = new CornerRadius(12), Padding = new Thickness(10, 8, 10, 8), Margin = new Thickness(0, 0, 0, 6), Background = Brush(Colors.White, 0xB0), BorderBrush = Brush(LatticeLook.Line), BorderThickness = new Thickness(1) };
    private static Button RowButton(Control? glyph, Control lines, string name)
    {
        var row = new DockPanel();
        if (glyph is not null) { glyph.Margin = new Thickness(0, 0, 10, 0); DockPanel.SetDock(glyph, Dock.Left); row.Children.Add(glyph); }
        var arrow = RightIcon(11, Muted); DockPanel.SetDock(arrow, Dock.Right); row.Children.Add(arrow);
        row.Children.Add(lines);
        var button = Plain(Framed(row), name); button.HorizontalAlignment = HorizontalAlignment.Stretch;
        return button;
    }
}
