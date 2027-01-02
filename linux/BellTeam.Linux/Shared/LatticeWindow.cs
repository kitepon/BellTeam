using System.ComponentModel;
using Avalonia;
using Avalonia.Animation;
using Avalonia.Animation.Easings;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Presenters;
using Avalonia.Controls.Primitives;
using Avalonia.Controls.Shapes;
using Path = Avalonia.Controls.Shapes.Path;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Styling;
using Avalonia.Threading;
using BellTeam.Core;
using static BellTeam.Linux.LatticeLook;

namespace BellTeam.Linux;

/// <summary>
/// The 工程表 window (screen-spec.md; Mac openWindow(id: "lattice")): its own window, one at a time, 一覧 then 工程表. Reads only while shown and not minimized;
/// the list every 10 s, the open chart over its SSE. Reminder settings are saved by the server. Mica is Windows-only: this window keeps its own gradient.
/// </summary>
public sealed class LatticeWindow : Window, IPageBack
{
    public static LatticeWindow? Current { get; private set; }
    public static LatticeWindow Open(LinuxWorkspace workspace, Func<string, Task> openChat, Action<string>? openDecision = null) => Current ??= new LatticeWindow(workspace, openChat) { OpenDecision = openDecision };
    /// <summary>決裁を開く of a 詳細: shows that decision on the 決裁箱 screen (the main window supplies it; null draws the block without the button).</summary>
    internal Action<string>? OpenDecision { get; set; }

    private readonly LinuxWorkspace workspace;
    private readonly Func<string, Task> openChat;
    private readonly Grid root = new();
    private readonly ContentControl page = new();
    private readonly Border pill;
    private readonly TextBlock pillText = new() { FontSize = 13, Foreground = Brush(Ink), VerticalAlignment = VerticalAlignment.Center };
    internal Func<DateTimeOffset> Now { get; set; } = () => DateTimeOffset.UtcNow;
    internal Func<double>? Clock { get; set; }
    private string origin;
    private LatticeChartList? list;
    private string? listProblem;      // null, OldServer, Reconnecting or LoginRequired
    private bool autoOpened;
    private CancellationTokenSource? listLoop;
    internal LatticeChartPage? Chart { get; private set; }
    internal LatticeStopsPage? Stops { get; private set; }
    // The chart 一覧 was opened from (switcher): back returns to that same page, scroll position included (screen-spec state diagram List --> Chart: back).
    private LatticeChartPage? back;
    internal Task ListRead { get; private set; } = Task.CompletedTask;

    internal LatticeWindow(LinuxWorkspace workspace, Func<string, Task> openChat)
    {
        this.workspace = workspace; this.openChat = openChat; origin = workspace.Server;
        Title = LinuxStrings.LatticeWindow_LatticeWindow_1; Width = 1360; Height = 860; MinWidth = 900; MinHeight = 600; UseLayoutRounding = true; Background = BellTheme.ConversationBackground;
        pill = Glass(Row(Spinner(14), Spaced(pillText, 8)), 99, new Thickness(14, 7, 16, 7), 0xF2);
        pill.HorizontalAlignment = HorizontalAlignment.Center; pill.VerticalAlignment = VerticalAlignment.Bottom; pill.Margin = new Thickness(0, 0, 0, 18); pill.IsVisible = false; pill.IsHitTestVisible = false;
        AutomationProperties.SetAutomationId(pillText, "lattice-list-status");
        root.Children.Add(page); root.Children.Add(pill); Content = root;
        ShowList();
        PropertyChanged += (_, e) => { if (e.Property == IsVisibleProperty || e.Property == WindowStateProperty) Sync(); };
        workspace.PropertyChanged += WorkspaceChanged;
        workspace.AccentsChanged += Repaint;
        // Android sends one Back both as Escape and as BackRequested: the phone shell's GoBack alone handles it there.
        AddHandler(KeyDownEvent, (_, e) => { if (e.Key == Key.Escape && !OperatingSystem.IsAndroid() && GoBack()) e.Handled = true; }, Avalonia.Interactivity.RoutingStrategies.Tunnel);
        Closed += (_, _) => { workspace.PropertyChanged -= WorkspaceChanged; workspace.AccentsChanged -= Repaint; StopAll(); if (ReferenceEquals(Current, this)) Current = null; };
    }

    private void Repaint() { if (Chart is { } chart) chart.Render(); else if (Stops is null && list is not null) RenderList(); }

    private void WorkspaceChanged(object? sender, PropertyChangedEventArgs args)
    {
        if (args.PropertyName != nameof(LinuxWorkspace.Connected)) return;
        if (Dispatcher.UIThread.CheckAccess()) Sync(); else Dispatcher.UIThread.Post(Sync);
    }

    internal Func<string, string, Task<Bitmap>> Avatar
        => (id, version) => workspace.AvatarAsync(id == LatticeChart.OwnerId ? $"{workspace.Server}api/owner/avatar?v={Uri.EscapeDataString(version)}" : $"{workspace.Server}api/bots/{Uri.EscapeDataString(id)}/avatar?v={Uri.EscapeDataString(version)}");
    internal (string? Name, string AvatarVersion) OwnerProfile => (workspace.Owner?.Name, workspace.Owner?.AvatarVersion ?? "");
    internal LatticePerson? Roster(string botId)
        => workspace.Bots.FirstOrDefault(bot => bot.Id == botId) is { } bot ? new LatticePerson(bot.Id, bot.DisplayName, bot.Color, bot.AvatarVersion, true) : null;
    internal string? CoordinatorBotId => list is null ? null : LatticeChart.CoordinatorBotId(list);
    internal bool ListSettled => list is not null || listProblem is not null;
    private bool Wanted => IsVisible && WindowState != WindowState.Minimized && workspace.Connected;

    /// <summary>Starts or stops reading for what is on screen. Another server drops everything drawn and starts at its list.</summary>
    internal void Sync()
    {
        if (origin != workspace.Server) { origin = workspace.Server; list = null; listProblem = null; autoOpened = false; back = null; ShowList(); }
        if (!Wanted) { StopAll(); return; }
        if (Chart is { } chart) { listLoop?.Cancel(); listLoop = null; if (!chart.Running) chart.Run(workspace.Management.Api, workspace.ConnectionToken); }
        else if (Stops is { } stops) { if (!stops.Running) stops.Run(workspace.Management.Api, workspace.ConnectionToken); }
        else if (listLoop is null) { listLoop = CancellationTokenSource.CreateLinkedTokenSource(workspace.ConnectionToken); ListRead = ReadListAsync(listLoop); }
    }
    private void StopAll() { listLoop?.Cancel(); listLoop = null; Chart?.Stop(); Stops?.Stop(); }

    // The reader owns its source: released once it has finished, so hide/show and chart switches leave no registration on the connection token.
    private async Task ReadListAsync(CancellationTokenSource source)
    {
        try { await PollListAsync(source.Token); }
        finally { if (ReferenceEquals(listLoop, source)) listLoop = null; source.Dispose(); }
    }
    private async Task PollListAsync(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try
            {
                var next = await workspace.Management.Api.ChartsAsync(token);
                if (token.IsCancellationRequested) return;
                list = next; listProblem = null;
                if (!autoOpened && LatticeChart.Shown(next) is [var only]) { autoOpened = true; OpenChart(only.ProjectId); return; }
                autoOpened = true;
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (BellApiException error) when (error.RequiresLogin) { listProblem = LatticeChart.LoginRequired; }
            catch (BellApiException error) when (error.Status == System.Net.HttpStatusCode.NotFound) { listProblem = LatticeChart.OldServer; list = null; }
            catch (Exception) { listProblem = LatticeChart.Reconnecting; }
            if (Chart is null && Stops is null) RenderList();
            try { await Task.Delay(TimeSpan.FromSeconds(10), token); } catch (OperationCanceledException) { return; }
        }
    }

    // MARK: 一覧

    internal void ShowList(bool fromChart = false)
    {
        back = fromChart ? Chart : null;
        Chart?.Stop(); Chart = null; Stops?.Stop(); Stops = null;
        RenderList(); Sync();
    }
    /// <summary>Back from 一覧 to the chart it was opened from (chevron + chart name, or Esc).</summary>
    internal bool ReturnToChart()
    {
        if (back is null) return false;
        listLoop?.Cancel(); listLoop = null; pill.IsVisible = false;
        Chart = back; back = null; page.Content = Chart; Chart.Render();
        Sync();
        return true;
    }
    // F90: the 10 s poll redraws only when what the page shows changed, and keeps the scroll viewer (and so its position) when it does.
    private ScrollViewer? listView;
    private string listShown = "";
    internal void RenderList()
    {
        pill.IsVisible = listProblem == LatticeChart.Reconnecting && list is not null; pillText.Text = listProblem ?? "";
        var signature = System.Text.Json.JsonSerializer.Serialize(new { listProblem, back = back?.ChartName, items = list is null ? null : LatticeChart.ListItems(list, Roster) });
        var onScreen = listView is not null && ReferenceEquals(page.Content, listView);
        if (onScreen && signature == listShown) return;
        listShown = signature;
        var body = new StackPanel { Margin = Compact ? new Thickness(16, 12, 16, 24) : new Thickness(40, 30, 40, 40), MaxWidth = 1180 };
        var header = new DockPanel { Margin = new Thickness(0, 0, 0, 22) };
        if (back is not null)
        {
            var backButton = Plain(Glass(Row(BackIcon(12, Muted), Spaced(Text(back.ChartName, 15, Ink, FontWeight.SemiBold), 8)), 14, new Thickness(12, 8, 14, 8), 0xB3), LinuxStrings.LatticeWindow_RenderList_1(back.ChartName));
            backButton.Margin = new Thickness(0, 0, 18, 0); backButton.Click += (_, _) => ReturnToChart(); DockPanel.SetDock(backButton, Dock.Left);
            AutomationProperties.SetAutomationId(backButton, "lattice-back"); header.Children.Add(backButton);
        }
        var title = Text(LinuxStrings.LatticeWindow_LatticeWindow_1, 28, Ink, FontWeight.Bold); DockPanel.SetDock(title, Dock.Left); header.Children.Add(title);
        if (list is not null && LatticeChart.Shown(list).Length > 0)
        {
            var stops = Action(LinuxStrings.Stops_Title); stops.Margin = new Thickness(18, 0, 0, 0); stops.VerticalAlignment = VerticalAlignment.Center; stops.HorizontalAlignment = HorizontalAlignment.Left; stops.Click += (_, _) => ShowStops();
            AutomationProperties.SetAutomationId(stops, "lattice-stops"); header.Children.Add(stops);
        }
        body.Children.Add(header);
        if (list is null && listProblem is { } problem && problem != LatticeChart.Reconnecting)
        {
            body.Children.Add(Notice(problem, problem == LatticeChart.OldServer ? LatticeChart.OldServerNext : null, problem == LatticeChart.OldServer ? (LinuxStrings.ApprovalsViews_NotUsable_1, () => Close()) : null));
        }
        else if (list is null) body.Children.Add(Notice(listProblem ?? LinuxStrings.FeatureEditor_InitializeAsync_1, null, null));
        else if (LatticeChart.Shown(list).Length == 0) body.Children.Add(Notice(LatticeChart.ListEmpty, null, (LinuxStrings.ApprovalsViews_NotUsable_1, () => Close())));
        else
        {
            var items = LatticeChart.ListItems(list, Roster);
            var pinned = items.Where(item => item.Coordinator).ToList();
            if (pinned.Count > 0) { body.Children.Add(Section(LinuxStrings.ConversationRow_Update_2)); body.Children.Add(Cards(pinned, true)); }
            body.Children.Add(Section(LinuxStrings.LatticeWindow_RenderList_7));
            var rest = Cards(items.Where(item => !item.Coordinator).ToList(), false);
            rest.Children.Add(NewChartCard()); body.Children.Add(rest);
        }
        if (onScreen) listView!.Content = body;
        else page.Content = listView = new ScrollViewer { Content = body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
    }
    // Render seam: the 一覧 scrolled to its last chart.
    internal void ScrollListToEnd() { if (page.Content is ScrollViewer list) { list.UpdateLayout(); list.ScrollToEnd(); } }
    private static TextBlock Section(string title) { var text = Text(title, 13, Muted, FontWeight.SemiBold); text.Margin = new Thickness(4, 6, 0, 10); return text; }
    // A phone shows one chart card per row at the page's width; the desktop wraps fixed-width cards.
    internal static bool Compact { get; set; }
    private Panel Cards(IReadOnlyList<LatticeListItem> items, bool wide)
    {
        Panel panel = Compact ? new StackPanel { Margin = new Thickness(0, 0, 0, 18) } : new WrapPanel { Margin = new Thickness(0, 0, 0, 18) };
        foreach (var item in items) panel.Children.Add(ListCard(item, wide));
        return panel;
    }
    private Button ListCard(LatticeListItem item, bool wide)
    {
        var grid = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto") };
        var left = new StackPanel();
        if (item.Coordinator) { var badge = CoordinatorBadge(); badge.HorizontalAlignment = HorizontalAlignment.Left; badge.Margin = new Thickness(0, 0, 0, 8); left.Children.Add(badge); }
        var name = Text(item.Name, wide ? 22 : 18, Ink, FontWeight.Bold); left.Children.Add(name);
        if (item.Updated.Length > 0) { var updated = Text(item.Updated + " JST", 12, Muted); updated.Margin = new Thickness(0, 4, 0, 12); left.Children.Add(updated); }
        var faces = new StackPanel { Orientation = Orientation.Horizontal };
        foreach (var (member, index) in item.Members.Select((member, index) => (member, index))) faces.Children.Add(new LatticeAvatar(member, 30, Avatar) { Margin = new Thickness(index == 0 ? 0 : -8, 0, 0, 0) });
        var waiting = Pill(Row(Shape(LinkGeometry, 11, item.Connections > 0 ? Violet : Muted), Spaced(Text(LinuxStrings.LatticeBoard_CardView_1(item.Connections), 12, item.Connections > 0 ? Violet : Muted, FontWeight.SemiBold), 5)), item.Connections > 0 ? Violet : Muted, 0x1A);
        // 催促 sits LEFT of 接続 with a 6px gap (Rapi's Apple reference); no badge when it is off.
        var chips = Row(faces);
        if (item.Reminders) { var nudge = ReminderBadge(); nudge.Margin = new Thickness(12, 0, 0, 0); chips.Children.Add(nudge); }
        waiting.Margin = new Thickness(item.Reminders ? 6 : 12, 0, 0, 0);
        chips.Children.Add(waiting);
        left.Children.Add(chips);
        grid.Children.Add(left);
        var ring = new LatticeRing(item.Done, item.Total, wide ? 64 : 52); Grid.SetColumn(ring, 1); ring.Margin = new Thickness(14, 0, 0, 0); grid.Children.Add(ring);
        var glass = Glass(grid, 20, new Thickness(20, 18, 20, 18)); glass.Width = Compact ? double.NaN : wide ? 560 : 360; glass.Margin = new Thickness(0, 0, Compact ? 0 : 16, 16);
        var button = Plain(glass, item.Label); button.Click += (_, _) => OpenChart(item.ProjectId);
        if (Compact) { button.HorizontalAlignment = HorizontalAlignment.Stretch; button.HorizontalContentAlignment = HorizontalAlignment.Stretch; }
        AutomationProperties.SetAutomationId(button, "lattice-chart-card");
        return button;
    }
    private static Border NewChartCard()
    {
        var body = new StackPanel();
        body.Children.Add(Row(PlusIcon(14, Muted), Spaced(Text(LinuxStrings.LatticeWindow_NewChartCard_1, 16, Muted, FontWeight.SemiBold), 8)));
        var text = Text(LatticeChart.NewChart, 13, Muted, wrap: true); text.Margin = new Thickness(0, 8, 0, 0); body.Children.Add(text);
        var dashed = new Grid { Width = Compact ? double.NaN : 360, Margin = new Thickness(0, 0, Compact ? 0 : 16, 16) };
        dashed.Children.Add(new Rectangle { RadiusX = 20, RadiusY = 20, Stroke = Brush(Muted, 0x80), StrokeThickness = 1.3, StrokeDashArray = [5, 4], Fill = Brush(Colors.White, 0x40) });
        dashed.Children.Add(new Border { Child = body, Padding = new Thickness(20, 18, 20, 18) });
        return new Border { Child = dashed };
    }
    /// <summary>An empty or failure view: what happened, what happens next, and the one optional action.</summary>
    internal static Control Notice(string text, string? next, (string Label, Action Run)? action, bool bud = false)
    {
        var stack = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, MaxWidth = 460, Margin = new Thickness(24, 60, 24, 24) };
        if (bud) { var image = new LatticeBud { Margin = new Thickness(0, 0, 0, 18) }; stack.Children.Add(image); }
        var main = Text(text, 18, Ink, FontWeight.SemiBold, wrap: true); main.TextAlignment = TextAlignment.Center; stack.Children.Add(main);
        AutomationProperties.SetAutomationId(main, "lattice-notice");
        if (next is not null) { var after = Text(next, 14, Muted, wrap: true); after.TextAlignment = TextAlignment.Center; after.Margin = new Thickness(0, 8, 0, 0); stack.Children.Add(after); }
        if (action is { } act) { var button = Action(act.Label, null, true); button.HorizontalAlignment = HorizontalAlignment.Center; button.Margin = new Thickness(0, 18, 0, 0); button.Click += (_, _) => act.Run(); stack.Children.Add(button); }
        return stack;
    }

    internal void ShowStops()
    {
        listLoop?.Cancel(); listLoop = null; pill.IsVisible = false;
        Chart?.Stop(); Chart = null; back = null;
        Stops = new LatticeStopsPage(this); page.Content = Stops;
        Sync();
    }

    // MARK: 工程表

    internal void OpenChart(string projectId)
    {
        listLoop?.Cancel(); listLoop = null; pill.IsVisible = false;
        Chart?.Stop(); back = null; Stops?.Stop(); Stops = null;
        Chart = new LatticeChartPage(this, projectId, list?.Charts.FirstOrDefault(chart => chart.ProjectId == projectId));
        page.Content = Chart;
        Sync();
    }
    /// <summary>A 接続 row of a task on another chart: that chart, and the card's 詳細 once its first snapshot is drawn.</summary>
    // The phone's back key closes 詳細 first; the next press leaves 工程表.
    public bool GoBack() => Chart?.CloseReminderSettings() == true || Chart?.CloseDetail() == true || Chart?.DiagramBack() == true || (Chart is null && ReturnToChart());

    internal void OpenCard(string projectId, string? cardId)
    {
        OpenChart(projectId);
        if (cardId is not null) Chart!.OpenWhenDrawn(cardId);
    }
    internal async Task OpenChatAsync(string botId)
    {
        try { await openChat(botId); }
        catch (Exception) { Chart?.Say(LinuxStrings.LatticeWindow_OpenChatAsync_1); }
    }
}

/// <summary>One open chart: toolbar, banner, member rail, the tree or the swimlanes, the 接続 panel and the detail sheet. Owns the feed while it is on screen.</summary>
internal sealed class LatticeChartPage : Grid
{
    private readonly LatticeWindow window;
    private readonly string projectId;
    private readonly LatticeChartSummary? summary;
    internal LatticeChartFeed Feed { get; } = new();
    // 過去ログ rows of closed trees (a457): read only while 過去ログ is open, dropped when it is left.
    private readonly LatticeHistoryFeed past = new();
    private CancellationTokenSource? run;
    private CancellationToken connectionToken;
    private LatticeReminderSettings? reminderSettings;
    private readonly Button reminderButton;
    internal LatticeBoard Board { get; }
    internal LatticeTreeView Tree { get; }
    // A chart narrower than this draws 担当 as a vertical list (screen-spec 工程表, the same width as Apple).
    private const double Narrow = 760;
    internal LatticeTaskList List { get; }
    private bool narrow;
    private bool Listed => narrow && View == "lanes";
    private readonly Border railGlass;
    private ScrollContentPresenter? presenter;
    // 図面: made on first use; it keeps the path the user took while this chart is open.
    internal LatticeDiagramView? Diagrams { get; private set; }
    // 「図面で見る」: the view, the tab's path and the card to come back to.
    private (string View, DiagramTrail Trail, string Card)? visit;
    // ツリー / 担当 / 過去ログ / 図面 ("tree" / "lanes" / "history" / "diagram"): ツリー by default, remembered while the app is open (screen-spec "ツリー").
    internal static string View { get; set; } = "tree";
    // 接続 panel: closed to a right-edge handle by default, open/closed remembered while the app is open (screen-spec, Owner 2026-11-14, as Mac).
    internal static bool WaitsOpen { get; set; }
    private readonly StackPanel history = new() { Margin = new Thickness(20, 14, 20, 24), Width = 680, HorizontalAlignment = HorizontalAlignment.Left, Background = Brushes.Transparent };
    private readonly Dictionary<string, Control> historyRows = [];
    private readonly Dictionary<string, Border> historyFrames = [];
    private readonly ScrollViewer scroller;
    private readonly Grid stage = new();
    // Two groups (switcher + view switch, then progress + counters); each wraps item by item, so a phone never cuts a control or draws the gear over it.
    private readonly WrapPanel toolbar = new() { ItemSpacing = 26, LineSpacing = 10 };
    private readonly Border bannerHost = new();
    private readonly StackPanel rail = new() { Margin = new Thickness(0, 6, 0, 0) };
    private readonly StackPanel waits = new();
    private ScrollViewer? waitScroller;
    internal void ScrollWaitsToEnd() { waitScroller?.UpdateLayout(); waitScroller?.ScrollToEnd(); }
    private readonly Border waitPanel;
    private readonly TextBlock waitCount = Text("", 12, Violet, FontWeight.SemiBold);
    private readonly ContentControl waitColumn = new();
    private readonly Grid board = new();
    private readonly Grid overlay = new();
    private readonly StackPanel pills = new() { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 10, 0, 0), IsHitTestVisible = false };
    private readonly ContentControl detailHost = new() { HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Stretch, ZIndex = 1 };
    private string? said;
    // The panel sits over the board. A board too narrow for it (a phone) is covered together with the rail and 接続;
    // one too short for its header and body (a phone in landscape) gives it the whole page, toolbar included.
    private void PlaceDetail()
    {
        var low = stage.Bounds.Height > 0 && stage.Bounds.Height < LatticeDetailPanel.Tall;
        var covers = low || board.Bounds.Width < LatticeDetailPanel.Wide + 24;
        Grid host = covers ? this : stage;   // over the stage from outside it: a dimmed (reconnecting) stage would show through the panel
        if (detailHost.Parent != host) { (detailHost.Parent as Panel)?.Children.Remove(detailHost); host.Children.Add(detailHost); }
        SetRow(detailHost, covers && !low ? 2 : 0); SetRowSpan(detailHost, low ? 3 : 1);
        // The board's own columns: the 担当 list spans the rail and 接続 too.
        SetColumn(detailHost, covers ? 0 : GetColumn(board)); SetColumnSpan(detailHost, covers ? 3 : GetColumnSpan(board));
        detailHost.Margin = covers ? default : board.Margin;
        (detailHost.Content as LatticeDetailPanel)?.Fit(low ? Bounds.Size : covers ? stage.Bounds.Size : board.Bounds.Size);
    }
    // A short fade at the board's right edge: the next column reads as "more to the right", not as a cut card.
    // A mask on the scrolled content itself, so it reaches the edge and leaves the scroll bar above it untouched.
    // The list has no next column, so it is not faded.
    private void FadeRightEdge()
    {
        if (presenter is not { } content) return;
        var width = content.Bounds.Width;
        content.OpacityMask = Listed ? null : new LinearGradientBrush
        {
            StartPoint = new RelativePoint(width - 36, 0, RelativeUnit.Absolute), EndPoint = new RelativePoint(width, 0, RelativeUnit.Absolute),
            GradientStops = [new GradientStop(Colors.Black, 0), new GradientStop(Colors.Transparent, 1)]
        };
    }
    private string? pendingDetail;
    internal void OpenWhenDrawn(string cardId) { pendingDetail = cardId; if (Feed.Snapshot is not null) Render(); }
    internal string? SelectedCard { get; private set; }
    internal string? HighlightedMember { get; private set; }
    public bool Running { get; private set; }

    public LatticeChartPage(LatticeWindow window, string projectId, LatticeChartSummary? summary)
    {
        this.window = window; this.projectId = projectId; this.summary = summary;
        reminderButton = Plain(Glass(Icons.Draw(Icons.Gear, 18, Brush(Ink)), 19, new Thickness(10), 0xD9), LatticeReminderSettings.Heading);
        reminderButton.Margin = new Thickness(14, 0, 0, 0);
        ToolTip.SetTip(reminderButton, LatticeReminderSettings.Heading);
        AutomationProperties.SetAutomationId(reminderButton, "lattice-chart-settings");
        reminderButton.Click += (_, _) => OpenReminderSettings();
        RowDefinitions = new RowDefinitions("Auto,Auto,*");
        var header = new DockPanel();
        DockPanel.SetDock(reminderButton, Dock.Right);
        header.Children.Add(reminderButton);
        header.Children.Add(toolbar);
        var bar = new Border { Child = header, Padding = new Thickness(18, 14, 18, 10) }; Children.Add(bar);
        SetRow(bannerHost, 1); Children.Add(bannerHost);
        Board = new LatticeBoard(window.Avatar) { Background = Brushes.Transparent };
        if (window.Clock is { } clock) Board.Clock = clock;
        Board.CardOpened += id => OpenDetail(id);
        List = new LatticeTaskList(window.Avatar);
        List.CardOpened += id => OpenDetail(id);
        Tree = new LatticeTreeView(window.Avatar) { Background = Brushes.Transparent };
        Tree.CardOpened += id => OpenDetail(id);
        scroller = new ScrollViewer { Content = View == "tree" ? Tree : Board, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Padding = new Thickness(0, 4, 0, 0) };
        scroller.ScrollChanged += (_, _) => { Board.ScrolledTo(scroller.Offset.X); LoadNextHistory(); };
        // A click on empty canvas clears the member highlight (screen-spec user path).
        scroller.AddHandler(PointerPressedEvent, (_, e) => { if (e.Source is ScrollViewer or LatticeBoard or LatticeTreeView or LatticeTaskList or ScrollContentPresenter && HighlightedMember is not null) Highlight(null); }, Avalonia.Interactivity.RoutingStrategies.Tunnel);
        scroller.TemplateApplied += (_, e) =>
        {
            presenter = e.NameScope.Find<ScrollContentPresenter>("PART_ContentPresenter")!;
            presenter.SizeChanged += (_, _) => FadeRightEdge();
        };
        // Posted: the redraw moves controls between parents, which must not happen inside their arrange.
        SizeChanged += (_, e) => { if (View == "lanes" && e.NewSize.Width < Narrow != narrow) Avalonia.Threading.Dispatcher.UIThread.Post(Render); };
        board.Children.Add(scroller);
        stage.ColumnDefinitions = new ColumnDefinitions("92,*,Auto");
        railGlass = Glass(new ScrollViewer { Content = rail, VerticalScrollBarVisibility = ScrollBarVisibility.Hidden, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled }, 22, new Thickness(8, 12, 8, 12)); railGlass.Margin = new Thickness(14, 4, 4, 16); railGlass.VerticalAlignment = VerticalAlignment.Top;
        stage.Children.Add(railGlass);
        SetColumn(board, 1); board.Margin = new Thickness(4, 4, 6, 16); stage.Children.Add(board);
        var waitScroll = waitScroller = new ScrollViewer { Content = waits, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
        var waitBody = new DockPanel(); var heading = new DockPanel { Margin = new Thickness(4, 0, 0, 12) }; DockPanel.SetDock(heading, Dock.Top);
        var fold = Plain(Row(RightIcon(12, Muted), RightIcon(12, Muted)), LinuxStrings.LatticeWindow_LatticeChartPage_1); fold.Width = 30; fold.Height = 30; fold.HorizontalContentAlignment = HorizontalAlignment.Center; fold.VerticalContentAlignment = VerticalAlignment.Center;
        fold.Click += (_, _) => ToggleWaits(); ToolTip.SetTip(fold, LinuxStrings.LatticeWindow_LatticeChartPage_1); AutomationProperties.SetAutomationId(fold, "lattice-waits-close"); DockPanel.SetDock(fold, Dock.Right); heading.Children.Add(fold);
        var countPill = Pill(waitCount, Violet, 0x1F, new Thickness(9, 3, 9, 3)); countPill.Margin = new Thickness(0, 0, 4, 0); DockPanel.SetDock(countPill, Dock.Right); heading.Children.Add(countPill);
        heading.Children.Add(Row(Shape(LinkGeometry, 14, Violet), Spaced(Text(LinuxStrings.LatticeWindow_LatticeChartPage_3, 16, Ink, FontWeight.Bold), 8)));
        waitBody.Children.Add(heading); waitBody.Children.Add(waitScroll);
        waitPanel = Glass(waitBody, 22, new Thickness(14, 16, 14, 12), 0xC7); waitPanel.Margin = new Thickness(6, 4, 16, 16); waitPanel.Width = 338;
        SetColumn(waitColumn, 2); stage.Children.Add(waitColumn);
        overlay.Children.Add(stage); overlay.Children.Add(pills);
        PlaceDetail();
        // Posted: placing moves the host between grids, which must not happen inside their arrange, and the outer Bounds are set by then.
        board.SizeChanged += (_, _) => Avalonia.Threading.Dispatcher.UIThread.Post(PlaceDetail);
        SetRow(overlay, 2); Children.Add(overlay);
        Feed.Changed += Render;
        past.Changed += Render;
        Render();
    }

    // 決裁箱拡張 (Delta, R3): asked once when an Owner-lane card's 詳細 opens, not on every snapshot; null = no block.
    private readonly Dictionary<string, LatticeDecision?> decisions = [];
    private BellApi? decisionApi;
    internal IReadOnlyDictionary<string, LatticeDecision?> Decisions => decisions;
    public void Run(BellApi api, CancellationToken connection)
    {
        connectionToken = connection;
        decisionApi = api; Running = true; run = CancellationTokenSource.CreateLinkedTokenSource(connection);
        _ = FollowAsync(api, run);
    }
    // A feed that ended on its own (not found, sign-in) stays "running" until Stop, as before; only its token source is released.
    private async Task FollowAsync(BellApi api, CancellationTokenSource source)
    {
        try { await Feed.RunAsync((onActivity, cancel) => WithOwner(api.LatticeEventsAsync(projectId, onActivity, cancel)), source.Token); }
        finally { if (ReferenceEquals(run, source)) run = null; source.Dispose(); }
    }
    public void Stop()
    {
        CloseReminderSettings();
        Running = false; run?.Cancel(); run = null; past.Reset(); Diagrams?.Stop();
    }

    private void OpenReminderSettings()
    {
        if (decisionApi is not { } api || reminderSettings is not null) return;
        var settings = new LatticeReminderSettings(api, projectId, ChartName, Feed, connectionToken,
            () => CloseReminderSettings(), () => window.ShowList());
        foreach (var child in Children) child.IsEnabled = false;
        reminderSettings = settings;
        SetRowSpan(settings, RowDefinitions.Count);
        Children.Add(settings);
        settings.Open();
    }

    internal bool CloseReminderSettings()
    {
        if (reminderSettings is not { } settings) return false;
        reminderSettings = null;
        settings.Dispose();
        Children.Remove(settings);
        foreach (var child in Children) child.IsEnabled = true;
        reminderButton.Focus();
        return true;
    }
    // Each snapshot carries the app's Owner profile, like Web's `owner` on its snapshot, so the reserved owner value is drawn by name and face.
    private async IAsyncEnumerable<LatticeSnapshot> WithOwner(IAsyncEnumerable<LatticeSnapshot> snapshots)
    {
        await foreach (var snapshot in snapshots) { var (name, version) = window.OwnerProfile; yield return snapshot with { OwnerName = name, OwnerAvatarVersion = version }; }
    }
    internal void Say(string text) { said = text; RenderPills(); }

    internal string ChartName => LatticeChart.ChartName(Feed.Snapshot?.Name ?? summary?.Name, Feed.Snapshot?.CreatedBy ?? summary?.CreatedBy, id => window.Roster(id)?.Name);
    private bool Coordinator => Feed.Snapshot?.Coordinator ?? summary?.Coordinator ?? false;
    private string? CoordinatorBotId => window.CoordinatorBotId ?? (Feed.Snapshot is { Coordinator: true, CreatedBy: { } creator } ? creator : null);

    internal void Render()
    {
        narrow = Bounds.Width > 0 && Bounds.Width < Narrow;
        var snapshot = Feed.Snapshot; var now = window.Now();
        // The key went away (the repository was unbound), or a chart without it opened on the last used view: ツリー.
        if (View == "diagram" && snapshot is { Diagrams: false }) { View = "tree"; visit = null; Diagrams?.Stop(); Diagrams = null; }
        RenderToolbar(snapshot);
        bannerHost.Child = null;
        // Views that replace the chart: not found, not on this server, sign-in, not readable yet.
        Control? replaced = Feed.Connection switch
        {
            LatticeConnection.NotFound => LatticeWindow.Notice(LatticeChart.NotFound, null, (LinuxStrings.LatticeReminderSettings_LatticeReminderSettings_3, () => window.ShowList())),
            LatticeConnection.Unsupported => LatticeWindow.Notice(LatticeChart.OldServer, LatticeChart.OldServerNext, (LinuxStrings.ApprovalsViews_NotUsable_1, () => window.Close())),
            LatticeConnection.Login when snapshot is null => LatticeWindow.Notice(LatticeChart.LoginRequired, null, null),
            _ when snapshot is { State: "unavailable" } => LatticeWindow.Notice(LatticeChart.Unavailable, LatticeChart.UnavailableNext, (LinuxStrings.LatticeReminderSettings_LatticeReminderSettings_3, () => window.ShowList()), bud: true),
            _ when snapshot is null => LatticeWindow.Notice(Feed.Connection == LatticeConnection.Reconnecting ? LatticeChart.Reconnecting : LinuxStrings.FeatureEditor_InitializeAsync_1, null, null),
            _ => null
        };
        if (replaced is not null) { Diagrams?.Stop(); overlay.Children.Clear(); overlay.Children.Add(replaced); overlay.Children.Add(pills); RenderPills(); return; }
        if (!overlay.Children.Contains(stage)) { overlay.Children.Clear(); overlay.Children.Add(stage); overlay.Children.Add(pills); }
        if (LatticeChart.Banner(snapshot!) is { } banner) bannerHost.Child = Banner(banner);
        ArgumentNullException.ThrowIfNull(snapshot);   // a missing snapshot is one of the replaced views above
        var drawing = View == "diagram";
        if (drawing)
        {
            var view = DiagramPage();
            if (!board.Children.Contains(view)) { board.Children.Clear(); board.Children.Add(view); }
            Board.Show(snapshot, Feed.LastDiff, now); Board.Highlight(HighlightedMember); Board.Select(SelectedCard);
            if (Running) view.Start(); else view.Draw();
        }
        else if (snapshot!.Cards.Length == 0) { board.Children.Clear(); board.Children.Add(LatticeWindow.Notice(LatticeChart.NoCards, null, null)); }
        else
        {
            if (!board.Children.Contains(scroller)) { board.Children.Clear(); board.Children.Add(scroller); }
            // The lanes are laid out in both views: the rail reads its members from them.
            Board.Show(snapshot, Feed.LastDiff, now); Board.Highlight(HighlightedMember); Board.Select(SelectedCard);
            if (View == "tree") { Tree.Show(snapshot, ChartName); Tree.Highlight(HighlightedMember); Tree.Select(SelectedCard); }
            // Pages are kept only while 過去ログ is open; history.closed changing under open pages reads the first page again (a457 rule 5).
            if (View != "history" || past.ClosedAtLoad is { } loaded && loaded != (snapshot.History?.Closed ?? 0)) past.Reset();
            if (View == "history") { if (!past.Opened) LoadHistory(); RenderHistory(past.With(snapshot), now); }
            // The 接続 rows are one panel: above the list when narrow, in the right-edge panel otherwise.
            if (Listed) { if (waitScroller!.Content == waits) waitScroller.Content = null; List.Show(snapshot, now, waits); List.Select(SelectedCard); List.Highlight(HighlightedMember); }
            else if (waitScroller!.Content != waits) { List.Children.Clear(); waitScroller.Content = waits; }
            Control center = View switch { "tree" => Tree, "history" => history, _ => Listed ? List : Board };
            if (!ReferenceEquals(scroller.Content, center)) { scroller.Content = center; treeOpened = false; }
            if (View == "tree" && !treeOpened) Avalonia.Threading.Dispatcher.UIThread.Post(OpenTree, Avalonia.Threading.DispatcherPriority.Background);
        }
        // 図面 takes the whole page: the rail and 接続 belong to the cards.
        var whole = Listed || drawing;
        railGlass.IsVisible = waitColumn.IsVisible = !whole;
        SetColumn(board, whole ? 0 : 1); SetColumnSpan(board, whole ? 3 : 1);
        board.Margin = Listed ? default : drawing ? new Thickness(8, 0, 8, 8) : new Thickness(4, 4, 6, 16);
        scroller.HorizontalScrollBarVisibility = Listed ? ScrollBarVisibility.Disabled : ScrollBarVisibility.Auto;
        FadeRightEdge();
        var live = Feed.Connection == LatticeConnection.Live;
        Board.Flowing = live;
        // Reconnecting keeps the last drawing, dimmed; last_verified is a little dimmed too.
        stage.Opacity = !live ? .5 : LatticeChart.Banner(snapshot) is { Dim: true } ? .78 : 1;
        RenderRail(snapshot); RenderWaits(snapshot, now);
        var shown = past.With(snapshot);
        if (pendingDetail is { } pending) { pendingDetail = null; if (LatticeChart.Detail(shown, pending, now) is not null) OpenDetail(pending, morph: false); }
        if (SelectedCard is { } selected) ShowDetail(selected, false);
        RenderPills();
    }

    // The tree opens at its left edge, where a phone-wide board shows only links: there it opens on the first card instead.
    private bool treeOpened;
    private void OpenTree()
    {
        if (treeOpened || View != "tree" || Tree.Layout.Cards.Count == 0) return;
        scroller.UpdateLayout();
        if (scroller.Viewport.Width <= 0) return;
        treeOpened = true;
        var first = Tree.Layout.Cards.Values.MinBy(node => node.Y)!;
        if (SelectedCard is null && first.X + first.Width > scroller.Viewport.Width) scroller.Offset = new Vector(first.X - 8, scroller.Offset.Y);
    }

    private void RenderPills()
    {
        pills.Children.Clear();
        var texts = new List<(string Text, bool Spin)>();
        if (Feed.Snapshot is not null && Feed.Connection is LatticeConnection.Reconnecting or LatticeConnection.Connecting) texts.Add((LatticeChart.Reconnecting, true));
        if (Feed.Snapshot is not null && Feed.Connection == LatticeConnection.Login) texts.Add((LatticeChart.LoginRequired, false));
        if (Feed.Snapshot is { } snapshot) texts.AddRange(LatticeChart.DegradedPills(snapshot).Select(text => (text, true)));
        if (said is { } message) texts.Add((message, false));
        foreach (var (text, spin) in texts)
        {
            var label = Text(text, 13, Ink); AutomationProperties.SetAutomationId(label, "lattice-status");
            var glass = Glass(spin ? Row(Spinner(14), Spaced(label, 8)) : label, 99, new Thickness(14, 7, 16, 7), 0xF2); glass.Margin = new Thickness(0, 0, 0, 8); glass.HorizontalAlignment = HorizontalAlignment.Center;
            pills.Children.Add(glass);
        }
    }

    private void RenderToolbar(LatticeSnapshot? snapshot)
    {
        reminderButton.IsVisible = snapshot is not null and not { State: "unavailable" };
        toolbar.Children.Clear();
        var switcherContent = new StackPanel { Orientation = Orientation.Horizontal };
        switcherContent.Children.Add(BackIcon(13, Muted));
        switcherContent.Children.Add(Spaced(Text(ChartName, 20, Ink, FontWeight.Bold), 10));
        if (Coordinator) switcherContent.Children.Add(Spaced(CoordinatorBadge(), 10));
        switcherContent.Children.Add(Spaced(DownIcon(11, Muted), 10));
        var switcher = Plain(Glass(switcherContent, 14, new Thickness(12, 8, 14, 8), 0xB3), LinuxStrings.LatticeWindow_RenderToolbar_2(ChartName, (Coordinator ? LinuxStrings.LatticeWindow_RenderToolbar_1 : "")));
        switcher.Click += (_, _) => window.ShowList(fromChart: true);
        AutomationProperties.SetAutomationId(switcher, "lattice-switcher");
        var lead = new WrapPanel { ItemSpacing = 14, LineSpacing = 10, Children = { switcher } }; toolbar.Children.Add(lead);
        var live = Feed.Connection == LatticeConnection.Live;
        var dot = new Ellipse { Width = 8, Height = 8, Fill = Brush(live ? Color.FromRgb(0x2E, 0xB3, 0x9E) : Muted) };
        if (live) Loop(dot, Pulse(1, .35, TimeSpan.FromSeconds(1.2)));
        var livePill = Pill(Row(dot, Spaced(Text(live ? LinuxStrings.ApprovalsViews_Toolbar_4 : LinuxStrings.LatticeWindow_RenderToolbar_4, 12, live ? Color.FromRgb(0x17, 0x6A, 0x5D) : Muted, FontWeight.SemiBold), 6)), live ? Color.FromRgb(0x2E, 0xB3, 0x9E) : Muted, 0x1F);
        lead.Children.Add(livePill);
        if (snapshot is null or { State: "unavailable" }) return;
        lead.Children.Add(ViewSwitch(LatticeChart.HistoryCount(snapshot), snapshot.Diagrams));
        var counts = LatticeChart.Counts(snapshot);
        var progress = Row(new LatticeRing(counts.Done, counts.Total, 40)); progress.Margin = new Thickness(0, 0, 14, 0);
        var stats = new WrapPanel { ItemSpacing = 8, LineSpacing = 10, Children = { progress } }; toolbar.Children.Add(stats);
        progress.Children.Add(Spaced(new StackPanel { Children = { Text(LinuxStrings.LatticeWindow_RenderToolbar_5, 11, Muted), Text($"{counts.Done} / {counts.Total}", 14, Ink, FontWeight.SemiBold) }, VerticalAlignment = VerticalAlignment.Center }, 8));
        stats.Children.Add(Counter(Arc(14, Violet, 1.8), LinuxStrings.LatticeWindow_RenderToolbar_6, counts.Working, Violet));
        stats.Children.Add(Counter(Shape(LinkGeometry, 13, Violet), LinuxStrings.LatticeWindow_LatticeChartPage_3, counts.Connections, Violet));
        stats.Children.Add(Counter(Shape(OctagonGeometry, 13, Red), LinuxStrings.LatticeWindow_RenderToolbar_8, counts.Blocked, Red));
    }
    /// <summary>The segmented control ツリー / 担当 / 過去ログ N.</summary>
    private Border ViewSwitch(int finished, bool diagrams)
    {
        Button View_(string label, string view) => Segment(label, View == view, "lattice-view-" + view, () => SetView(view));
        var parts = new List<Control> { View_(LinuxStrings.LatticeWindow_ViewSwitch_3, "tree"), View_(LinuxStrings.LatticeWindow_ViewSwitch_4, "lanes"), View_(LinuxStrings.LatticeWindow_ViewSwitch_5(finished), "history") };
        if (diagrams) parts.Add(View_(LinuxStrings.Diagram_Tab, "diagram"));
        return new Border { Child = Row([.. parts]), CornerRadius = new CornerRadius(10), Padding = new Thickness(3), Background = Brush(Muted, 0x1F), VerticalAlignment = VerticalAlignment.Center };
    }
    /// <summary>One part of a segmented control (the view switch, and 段ごと / 担当ごと in the narrow list).</summary>
    internal static Button Segment(string label, bool on, string id, Action click)
    {
        var face = new Border { Child = Text(label, 12.5, on ? Ink : Muted, on ? FontWeight.SemiBold : FontWeight.Normal), CornerRadius = new CornerRadius(8), Padding = new Thickness(14, 5, 14, 5), Background = on ? Brush(Colors.White) : Brushes.Transparent };
        if (on) face.BoxShadow = new BoxShadows(new BoxShadow { OffsetY = 1, Blur = 6, Color = Color.FromArgb(20, Ink.R, Ink.G, Ink.B) });
        var button = Plain(face, label + (on ? LinuxStrings.LatticeWindow_ViewSwitch_1 : LinuxStrings.LatticeWindow_ViewSwitch_2));
        AutomationProperties.SetAutomationId(button, id);
        button.Click += (_, _) => click();
        return button;
    }
    /// <summary>Switches the center between the tree, the lanes and 過去ログ; 詳細, highlight and the selected card's scroll position carry over.</summary>
    internal void SetView(string view)
    {
        if (View == view) return;
        // Leaving a visit by the switch ends it: the tab keeps the path from before.
        if (visit is { } from) { visit = null; Diagrams?.Use(from.Trail); }
        View = view; Render();
        if (SelectedCard is { } selected) { scroller.UpdateLayout(); ScrollToCard(selected); }
    }

    private LatticeDiagramView DiagramPage() => Diagrams ??= new LatticeDiagramView(
        (diagram, task) => decisionApi is { } api && Running ? ((onActivity, cancel) => api.DiagramEventsAsync(projectId, diagram, task, onActivity, cancel), connectionToken) : null,
        id => _ = OpenTaskAsync(id), LeaveVisit) { Who = Who };
    private string Who(DiagramTask task)
        => Feed.Snapshot is { } snapshot && LatticeChart.Detail(past.With(snapshot), task.Id, window.Now()) is { } detail ? LatticeChart.NameOf(detail.Producer)
            : window.Roster(task.Producer ?? task.Lane ?? "")?.Name ?? task.Producer ?? task.Lane ?? "";
    // A task the chart snapshot no longer holds is found in the history pages.
    private async Task OpenTaskAsync(string cardId)
    {
        while (Feed.Snapshot is { } snapshot && decisionApi is { } api && run is { } running)
        {
            if (LatticeChart.Detail(past.With(snapshot), cardId, window.Now()) is not null) { OpenDetail(cardId, morph: false); return; }
            if (past.Loading || past.Failed || (past.Opened && past.Next is null)) return;
            await past.LoadAsync((before, token) => api.LatticeHistoryAsync(projectId, before, token), running.Token);
        }
    }
    /// <summary>「図面で見る」: 図面 at this task's parts; back from its first diagram returns to this 詳細.</summary>
    internal void SeeInDiagram(string cardId)
    {
        var page = DiagramPage();
        visit = (visit?.View ?? View, visit?.Trail ?? page.Trail, cardId);
        CloseDetail();
        page.Use(new DiagramTrail(cardId));
        View = "diagram"; Render();
    }
    private void LeaveVisit()
    {
        if (visit is not { } from) return;
        visit = null; Diagrams!.Use(from.Trail);
        View = from.View; Render();
        _ = OpenTaskAsync(from.Card);
    }
    internal bool DiagramBack() => View == "diagram" && Diagrams?.GoBack() == true;

    // a457: the first page when 過去ログ opens, the next when the list scrolls to its end while next is not null.
    private void LoadHistory()
    {
        if (decisionApi is { } api && run is { } running) _ = past.LoadAsync((before, token) => api.LatticeHistoryAsync(projectId, before, token), running.Token);
    }
    private void LoadNextHistory()
    {
        if (View != "history" || !past.Opened || past.Next is null || past.Loading || scroller.Offset.Y + scroller.Viewport.Height < scroller.Extent.Height - 120) return;
        LoadHistory(); Render();
    }
    /// <summary>過去ログ: finished cards under JST day headings, newest first; a row opens 詳細.</summary>
    private void RenderHistory(LatticeSnapshot snapshot, DateTimeOffset now)
    {
        history.Children.Clear(); historyRows.Clear(); historyFrames.Clear();
        var log = LatticeChart.History(snapshot, now);
        if (log.Count == 0 && !past.Loading) { var none = Text(LinuxStrings.LatticeWindow_RenderHistory_1, 14, Muted); none.Margin = new Thickness(4, 10, 0, 0); history.Children.Add(none); return; }
        foreach (var group in log.Groups)
        {
            var heading = Text(group.Heading, 12.5, Muted, FontWeight.SemiBold); heading.Margin = new Thickness(4, 10, 0, 8); history.Children.Add(heading);
            foreach (var row in group.Rows)
            {
                var dock = new DockPanel();
                var time = Text(row.Time, 12, Muted); time.Margin = new Thickness(14, 0, 0, 0); DockPanel.SetDock(time, Dock.Right); dock.Children.Add(time);
                var name = Text(LatticeChart.NameOf(row.Owner), 12, Muted); name.Margin = new Thickness(6, 0, 0, 0); DockPanel.SetDock(name, Dock.Right); dock.Children.Add(name);
                var face = new LatticeAvatar(row.Owner, 20, window.Avatar) { Margin = new Thickness(12, 0, 0, 0) }; DockPanel.SetDock(face, Dock.Right); dock.Children.Add(face);
                var glyph = StateGlyph(row.Card.State, 14, Violet); glyph.Margin = new Thickness(0, 0, 10, 0); DockPanel.SetDock(glyph, Dock.Left); dock.Children.Add(glyph);
                var title = Text(LatticeChart.Title(row.Card), 13.5, Ink, FontWeight.SemiBold); if (row.Card.State == "retired") title.TextDecorations = TextDecorations.Strikethrough;
                dock.Children.Add(title);
                var frame = new Border { Child = dock, CornerRadius = new CornerRadius(10), Padding = new Thickness(12, 8, 12, 8), Margin = new Thickness(0, 0, 0, 6), Background = Brush(Colors.White, 0xD9), BorderBrush = Brush(LatticeLook.Line), BorderThickness = new Thickness(1) };
                var button = Plain(frame, row.Label); var id = row.Id; button.Click += (_, _) => OpenDetail(id);
                AutomationProperties.SetAutomationId(button, "lattice-history-row");
                historyRows[id] = button; historyFrames[id] = frame; history.Children.Add(button);
            }
        }
        // The rows already known stay; one row ends the list: the failed page (a 読み直す asks it again) or the page being read.
        if (past.Failed)
        {
            var again = Action(LinuxStrings.ApprovalsViews_LinkPanel_12); again.Click += (_, _) => past.Retry(); AutomationProperties.SetAutomationId(again, "lattice-history-retry");
            var failed = Row(Text(LinuxStrings.LatticeWindow_RenderHistory_3, 13, Muted), Spaced(again, 12)); failed.Margin = new Thickness(4, 10, 0, 0); history.Children.Add(failed);
        }
        else if (past.Loading) { var reading = Row(Spinner(14), Spaced(Text(LinuxStrings.FeatureEditor_InitializeAsync_1, 13, Muted), 8)); reading.Margin = new Thickness(4, 10, 0, 0); history.Children.Add(reading); }
        ApplyHistory();
    }
    /// <summary>The selected card's ring and the member highlight on 過去ログ rows, as the tree and the lanes show them.</summary>
    private void ApplyHistory()
    {
        var on = HighlightedMember is { } member && Feed.Snapshot is { } snapshot ? LatticeChart.Highlight(past.With(snapshot), member).Cards : null;
        foreach (var (id, row) in historyRows)
        {
            row.Opacity = on is not null && !on.Contains(id) ? .28 : 1;
            var selected = id == SelectedCard; var frame = historyFrames[id];
            frame.BorderBrush = Brush(selected ? Violet : LatticeLook.Line); frame.BorderThickness = new Thickness(selected ? 2 : 1); frame.Padding = selected ? new Thickness(11, 7, 11, 7) : new Thickness(12, 8, 12, 8);
        }
    }

    private static Border Counter(Control glyph, string label, int count, Color color)
    {
        var pill = Pill(Row(glyph, Spaced(Text(label, 12.5, Ink), 6), Spaced(Text(count.ToString(), 14, color, FontWeight.Bold), 6)), Colors.White, 0xB3, new Thickness(12, 6, 13, 6));
        pill.BorderBrush = Brush(Colors.White); pill.BorderThickness = new Thickness(1);
        AutomationProperties.SetName(pill, $"{label} {count}");
        return pill;
    }

    private Border Banner(LatticeBanner banner)
    {
        var amber = banner.Tone == "amber"; var color = amber ? Amber : Slate;
        var text = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        text.Children.Add(Text(banner.Text, 14, Ink, FontWeight.SemiBold, wrap: true)); text.Children.Add(Text(banner.Next, 12.5, Muted, wrap: true));
        var dock = new DockPanel();
        var talk = Action(LinuxStrings.LatticeWindow_Banner_1, ChatGlyph); talk.Margin = new Thickness(12, 0, 0, 0); DockPanel.SetDock(talk, Dock.Right);
        talk.IsEnabled = CoordinatorBotId is not null; talk.Click += (_, _) => { if (CoordinatorBotId is { } coordinator) _ = window.OpenChatAsync(coordinator); };
        dock.Children.Add(talk);
        var glyph = amber ? WarningIcon(18, color) : InfoIcon(18, color); glyph.Margin = new Thickness(0, 0, 12, 0); DockPanel.SetDock(glyph, Dock.Left); dock.Children.Add(glyph);
        dock.Children.Add(text);
        var border = new Border { Child = dock, CornerRadius = new CornerRadius(14), Padding = new Thickness(16, 10, 12, 10), Margin = new Thickness(18, 0, 18, 10), Background = Brush(amber ? Color.FromRgb(0xFF, 0xF1, 0xD6) : Color.FromRgb(0xE6, 0xEC, 0xF3), 0xF0), BorderBrush = Brush(color, 0x55), BorderThickness = new Thickness(1) };
        AutomationProperties.SetAutomationId(border, "lattice-banner");
        return border;
    }

    private void RenderRail(LatticeSnapshot snapshot)
    {
        rail.Children.Clear();
        foreach (var item in LatticeChart.Rail(snapshot, Board.Layout))
        {
            var face = new Grid { Width = 50, Height = 50, Margin = new Thickness(0, 0, 0, 10) };
            var ring = new Border { CornerRadius = new CornerRadius(16), BorderThickness = new Thickness(2.4), BorderBrush = HighlightedMember == item.BotId ? Brush(Violet) : Brushes.Transparent };
            face.Children.Add(ring);
            face.Children.Add(new LatticeAvatar(item.Member, 40, window.Avatar) { HorizontalAlignment = HorizontalAlignment.Center });
            if (item.Working) face.Children.Add(Arc(50, Accent(item.Member), 2.2));
            if (item.Blocked) face.Children.Add(new Ellipse { Width = 12, Height = 12, Fill = Brush(Red), Stroke = Brushes.White, StrokeThickness = 2, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top });
            if (item.Connections > 0)
            {
                var badge = Pill(Row(Shape(LinkGeometry, 9, Colors.White), Spaced(Text(item.Connections.ToString(), 10, Colors.White, FontWeight.Bold), 3)), Violet, 0xFF, new Thickness(5, 1, 6, 1));
                badge.HorizontalAlignment = HorizontalAlignment.Right; badge.VerticalAlignment = VerticalAlignment.Bottom; badge.Margin = new Thickness(0, 0, -4, -2); face.Children.Add(badge);
            }
            var state = string.Join(LinuxStrings.ApprovalsDetail_Answered_4, new[] { item.Working ? LinuxStrings.LatticeWindow_RenderToolbar_6 : null, item.Blocked ? LinuxStrings.LatticeWindow_RenderRail_3 : null, item.Connections > 0 ? LinuxStrings.LatticeBoard_CardView_1(item.Connections) : null }.OfType<string>());
            var button = Plain(face, LinuxStrings.LatticeWindow_RenderRail_6(item.Member.Name, (state.Length > 0 ? LinuxStrings.LatticeWindow_RenderRail_5(state) : "")));
            ToolTip.SetTip(button, item.Member.Name); var id = item.BotId; button.Click += (_, _) => Highlight(HighlightedMember == id ? null : id);
            rail.Children.Add(button);
        }
    }
    internal void Highlight(string? botId) { HighlightedMember = botId; Board.Highlight(botId); Tree.Highlight(botId); List.Highlight(botId); ApplyHistory(); if (Feed.Snapshot is { } snapshot) { RenderRail(snapshot); RenderWaits(snapshot, window.Now()); } }

    private static string GlyphState(string tone) => tone switch { "working" => "in-progress", "blocked" => "blocked", "ready" => "ready", "done" => "done", "retired" => "retired", _ => "pending" };

    private void RenderWaits(LatticeSnapshot snapshot, DateTimeOffset now)
    {
        waits.Children.Clear();
        var rows = LatticeChart.ConnectionRows(snapshot, now);
        waitCount.Text = LinuxStrings.LatticeWindow_RenderWaits_1(rows.Count);
        waitColumn.Content = WaitsOpen ? waitPanel : WaitHandle(rows.Count, rows.Any(row => row.Emphasized));
        var on =HighlightedMember is { } member ? LatticeChart.Highlight(snapshot, member).Connections : null;
        if (rows.Count == 0) { var none = Text(LinuxStrings.LatticeWindow_RenderWaits_2, 13, Muted, wrap: true); none.Margin = new Thickness(4); waits.Children.Add(none); return; }
        foreach (var row in rows)
        {
            var body = new StackPanel();
            // Reads on its own (screen-spec 接続 and ブロック): the connected card + owner, the entry's reason, then what the 接続 is and, for a task of another chart, who makes it.
            var head = new DockPanel();
            var length = Text(LinuxStrings.LatticeBoard_CardView_1(row.Length), 12, Muted); length.Margin = new Thickness(8, 0, 0, 0); DockPanel.SetDock(length, Dock.Right); head.Children.Add(length);
            var face = new LatticeAvatar(row.Owner, 24, window.Avatar); DockPanel.SetDock(face, Dock.Left); head.Children.Add(face);
            head.Children.Add(Spaced(Text(row.Headline, 14, Ink, FontWeight.Bold, wrap: true), 8));
            body.Children.Add(head);
            var owner = Text(row.OwnerText, 12, Muted); owner.Margin = new Thickness(32, 2, 0, 0); body.Children.Add(owner);
            if (row.Reason.Length > 0) { var reason = Text(row.Reason, 12, Muted, wrap: true); reason.Margin = new Thickness(32, 2, 0, 0); body.Children.Add(reason); }
            if (row.Kind == "priority")
            {
                var asked = new DockPanel { Margin = new Thickness(0, 10, 0, 10) }; var asker = new LatticeAvatar(row.Agent, 20, window.Avatar) { Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Top }; DockPanel.SetDock(asker, Dock.Left);
                asked.Children.Add(asker); asked.Children.Add(Text(row.Mark, 13, Ink, FontWeight.SemiBold, wrap: true)); body.Children.Add(asked);
            }
            else { var marker = Text(row.Mark, 12, Muted, wrap: true); marker.Margin = new Thickness(0, 10, 0, row.Kind == "task" ? 4 : 10); body.Children.Add(marker); }
            if (row.Kind == "task")
            {
                var awaited = new DockPanel(); var awaitedGlyph = StateGlyph(GlyphState(row.Info.Tone), 13, Violet);
                awaitedGlyph.Margin = new Thickness(0, 0, 8, 0); DockPanel.SetDock(awaitedGlyph, Dock.Left); awaited.Children.Add(awaitedGlyph); awaited.Children.Add(Text(row.Title, 13.5, Ink, FontWeight.SemiBold, wrap: true));
                var title = new Border { Child = awaited, CornerRadius = new CornerRadius(12), Padding = new Thickness(10, 7, 10, 7), Margin = new Thickness(0, 0, 0, 8), Background = Brush(Muted, 0x12), BorderBrush = Brush(LatticeLook.Line), BorderThickness = new Thickness(1) };
                body.Children.Add(title);
                if (row.Chart is { } chartName) { var chartLine = Text(chartName, 12, Muted); chartLine.Margin = new Thickness(0, -4, 0, 8); body.Children.Add(chartLine); }
                var producerLine = Row(Text(LinuxStrings.LatticeWindow_RenderWaits_4, 11.5, Muted), Spaced(new LatticeAvatar(row.Producer, 20, window.Avatar), 8), Spaced(Text(LatticeChart.NameOf(row.Producer), 13, row.Producer is { Known: true } ? Ink : Muted, FontWeight.SemiBold), 6));
                body.Children.Add(producerLine);
                var stateLine = Row(StateGlyph(GlyphState(row.Info.Tone), 13, Violet), Spaced(Text(row.StateText, 12.5, row.Emphasized ? Red : Muted, row.Emphasized ? FontWeight.SemiBold : FontWeight.Normal, wrap: true), 6));
                stateLine.Margin = new Thickness(0, 6, 0, 10); body.Children.Add(stateLine);
            }
            var chat = Action(LinuxStrings.LatticeWindow_RenderWaits_5, ChatGlyph); chat.IsEnabled = row.CanChat; var producerId = row.Producer?.BotId;
            chat.Click += (_, _) => { if (producerId is not null) _ = window.OpenChatAsync(producerId); };
            if (!row.CanChat) ToolTip.SetTip(chat, LinuxStrings.LatticeWindow_RenderWaits_6);
            var go = Action(LinuxStrings.LatticeWindow_RenderWaits_7, ForwardGlyph); var target = row.CardId; var external = row.External;
            go.Click += (_, _) => { if (external is not null) window.OpenCard(external.ProjectId, external.CardId); else GoTo(target); };
            // task: 会話を開く + 工程へ移動 (the awaited task); priority: 工程へ移動 (the connected card); schedule: no button (Lattice gives only its id).
            if (row.Kind == "task") body.Children.Add(Row(chat, go)); else if (row.Kind == "priority") body.Children.Add(Row(go));
            var card = new Border { Child = body, CornerRadius = new CornerRadius(16), Padding = new Thickness(14, 12, 12, 12), Margin = new Thickness(0, 0, 0, 10),
                Background = Brush(row.Emphasized ? Color.FromRgb(0xFF, 0xEC, 0xE8) : Colors.White, row.Emphasized ? (byte)0xF2 : (byte)0xCC), BorderBrush = Brush(row.Emphasized ? Red : Colors.White, row.Emphasized ? (byte)0x80 : (byte)0xFF), BorderThickness = new Thickness(row.Emphasized ? 1.4 : 1) };
            card.Opacity = on is not null && !on.Contains(row.Key) ? .35 : 1;
            AutomationProperties.SetName(card, row.Label); AutomationProperties.SetAutomationId(card, "lattice-wait");
            waits.Children.Add(card);
        }
    }

    /// <summary>The folded 接続 panel: a slim right-edge handle (open chevrons, link glyph, count; the count is red when a row's producer is in ブロック).</summary>
    private Button WaitHandle(int count, bool emphasized)
    {
        var tone = emphasized ? Red : Violet;
        var stack = new StackPanel { Spacing = 10, HorizontalAlignment = HorizontalAlignment.Center };
        stack.Children.Add(Row(BackIcon(11, Muted), BackIcon(11, Muted)));
        stack.Children.Add(Shape(LinkGeometry, 16, Ink));
        stack.Children.Add(Pill(Text(count.ToString(), 13, tone, FontWeight.Bold), tone, 0x1F, new Thickness(7, 2, 7, 2)));
        var glass = Glass(stack, 22, new Thickness(0, 18, 0, 12), 0xC7); glass.Width = 48;
        var handle = Plain(glass, LinuxStrings.LatticeWindow_WaitHandle_1(count)); handle.Margin = new Thickness(6, 4, 16, 16); handle.VerticalAlignment = VerticalAlignment.Stretch;
        handle.Click += (_, _) => ToggleWaits(); ToolTip.SetTip(handle, LinuxStrings.LatticeWindow_WaitHandle_2); AutomationProperties.SetAutomationId(handle, "lattice-waits-open");
        return handle;
    }
    internal void ToggleWaits() { WaitsOpen = !WaitsOpen; if (Feed.Snapshot is { } snapshot) RenderWaits(snapshot, window.Now()); }

    /// <summary>工程へ移動: the board scrolls to the card when it is drawn (not archived, not 過去ログ) and opens its detail either way.</summary>
    internal void GoTo(string cardId)
    {
        ScrollToCard(cardId);
        OpenDetail(cardId);
    }
    internal Rect? CardRect(string id) => View switch { "tree" => Tree.CardRect(id), "lanes" => Listed ? List.CardRect(id) : Board.CardRect(id), _ => HistoryRect(id) };
    // A 過去ログ row's place in the scrolled content (the panel's margin included); empty before layout or for an unfinished card.
    private Rect? HistoryRect(string id)
    {
        if (!historyRows.TryGetValue(id, out var row) || row.Bounds.Height == 0 || row.TranslatePoint(new Point(), history) is not { } at) return null;
        return new Rect(at.X + history.Margin.Left, at.Y + history.Margin.Top, row.Bounds.Width, row.Bounds.Height);
    }
    private Control? CardElement(string id) => View switch { "tree" => Tree.CardElement(id), "lanes" => Listed ? List.CardElement(id) : Board.CardElement(id), _ => historyRows.GetValueOrDefault(id) };
    private bool ScrollToCard(string cardId)
    {
        if (CardRect(cardId) is not { } rect) return false;
        // The lanes keep their names at the left edge; the tree and 過去ログ have none.
        if (View is "tree" or "history" || Listed) { scroller.UpdateLayout(); scroller.Offset = new Vector(Math.Max(0, rect.X - 40), Math.Max(0, rect.Y - 60)); }
        else ScrollBoard(rect.X, rect.Y);
        return true;
    }
    /// <summary>Brings a board point near the top left, clear of the lane names.</summary>
    internal void ScrollBoard(double x, double y) { scroller.UpdateLayout(); scroller.Offset = new Vector(Math.Max(0, x - LatticeChart.LabelWidth - 40), Math.Max(0, y - 60)); }

    internal void OpenDetail(string cardId, bool morph = true) { SelectedCard = cardId; Board.Select(cardId); Tree.Select(cardId); List.Select(cardId); ApplyHistory(); LoadDecision(cardId); ShowDetail(cardId, morph); }
    private async void LoadDecision(string cardId)
    {
        if (decisionApi is not { } source || run is not { } running || Feed.Snapshot?.Cards.FirstOrDefault(card => card.Id == cardId) is not { Producer: LatticeChart.OwnerId, Plan: { } plan, TaskId: { } task }) return;
        var decision = await source.DecisionAsync(projectId, plan, task, running.Token);
        if (running.IsCancellationRequested) return;
        decisions[cardId] = decision;
        if (SelectedCard == cardId) ShowDetail(cardId, false);
    }
    internal bool CloseDetail()
    {
        if (SelectedCard is null) return false;
        var card = SelectedCard; SelectedCard = null; detailHost.Content = null; Board.Select(null); Tree.Select(null); List.Select(null); ApplyHistory();
        CardElement(card)?.Focus();
        return true;
    }
    private void ShowDetail(string cardId, bool morph)
    {
        if (Feed.Snapshot is not { } snapshot) return;
        var shown = past.With(snapshot);
        if (LatticeChart.Detail(shown, cardId, window.Now()) is not { } detail) return;   // a card that left the snapshot keeps what was last shown
        var panel = detailHost.Content as LatticeDetailPanel;
        if (panel?.CardId != cardId)
        {
            panel = new LatticeDetailPanel(cardId, new(() => CloseDetail(), GoTo, card => window.OpenCard(card.ProjectId, card.CardId), id => _ = window.OpenChatAsync(id), window.OpenDecision, window.Avatar, Feed.Snapshot is { Diagrams: true } ? SeeInDiagram : null));
            AutomationProperties.SetAutomationId(panel, "lattice-detail");
            detailHost.Content = panel;
            PlaceDetail();
        }
        var decision = decisions.GetValueOrDefault(cardId);
        AutomationProperties.SetName(panel, LatticeChart.CardLabel(detail.Card, detail.Producer));
        panel.Draw(detail, LatticeChart.Now(shown, detail, decision, window.Now()), decision);
        if (!morph || !Motion) return;
        // card -> 詳細: the sheet grows out of the card (FLIP: start at the card's place and size, settle on the spring curve).
        var source = CardElement(cardId);
        detailHost.UpdateLayout();
        if (source is null || !source.IsVisible || panel.Bounds.Width == 0 || source.TranslatePoint(new Point(), panel) is not { } from) return;
        var startX = source.Bounds.Width / panel.Bounds.Width; var startY = source.Bounds.Height / Math.Max(1, panel.Bounds.Height);
        panel.RenderTransformOrigin = new RelativePoint(0, 0, RelativeUnit.Relative);
        var settle = new Animation
        {
            Duration = TimeSpan.FromMilliseconds(380), Easing = new CubicEaseOut(),
            Children =
            {
                new KeyFrame { Cue = new Cue(0), Setters = { new Setter(ScaleTransform.ScaleXProperty, startX), new Setter(ScaleTransform.ScaleYProperty, startY), new Setter(TranslateTransform.XProperty, from.X), new Setter(TranslateTransform.YProperty, from.Y), new Setter(OpacityProperty, .4) } },
                new KeyFrame { Cue = new Cue(1), Setters = { new Setter(ScaleTransform.ScaleXProperty, 1d), new Setter(ScaleTransform.ScaleYProperty, 1d), new Setter(TranslateTransform.XProperty, 0d), new Setter(TranslateTransform.YProperty, 0d), new Setter(OpacityProperty, 1d) } }
            }
        };
        _ = settle.RunAsync(panel);
    }
}
