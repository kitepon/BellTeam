using System.Text.Json.Nodes;
using Avalonia.Automation;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Input;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Platform.Storage;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed partial class MainWindow : Window, IMessageHost, IInspectorHost
{
    private readonly LinuxWorkspace model;
    private readonly SettingsStore settingsStore;
    private readonly ISessionTokenStore tokens;
    private readonly DesktopAccessSession? access;
    private readonly DesktopNotifications? notifications;
    // startup-screen.machine.json: which full-window screen is shown; every screen can follow every other.
    private readonly StateMachineRunner startupScreen = new(LinuxMachines.Load("startup-screen"));
    private StartupPhase startup => Enum.Parse<StartupPhase>(startupScreen.Value.GetValue<string>(), ignoreCase: true);
    private int connectGeneration;
    private bool connecting;
    private string? lastAddress;
    // Failed startup connections since the last success; the next automatic try waits ReconnectBackoff for this number. A manual try does not reset it.
    private int startupAttempt;
    private CancellationTokenSource? startupRetry;
    // Off for the render seams, which capture a screen and must not move on by themselves.
    public bool AutoRetry { get; set; } = true;
    private bool loadingOlder;
    private bool unreadNew; // a message arrived while the reader was away from the bottom
    private bool syncingComposer;
    private string attachmentKey = "", queueKey = "";

    // ---- sidebar ----
    private readonly StackPanel list = new();
    private readonly Dictionary<ChatTarget, ConversationRow> rows = [];
    private bool listQueued;
    private readonly TextBox search = new() { Classes = { "bare", "search" }, FontSize = 16, PlaceholderText = LinuxStrings.MainWindow_search_1, VerticalContentAlignment = VerticalAlignment.Center };
    private readonly TextBlock searchHint = new() { Text = "Ctrl+K", FontSize = 14, Foreground = BellTheme.Muted, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(6, 0, 0, 0) };
    private readonly Button clearSearch;
    private readonly Button addMenu;
    private readonly Button updateBadge;
    // 決裁箱 entry (screen-spec entry A): the pinned row at the top of the left column; its count is the pending count of every origin.
    private readonly ApprovalsHub approvals;
    private readonly LinuxApprovalBoxDevice? approvalBox;
    private readonly Button approvalsEntry;
    private readonly Border accountsBanner = new() { Background = new SolidColorBrush(Color.Parse("#1FFF9500")), CornerRadius = new CornerRadius(10), Padding = new Thickness(11, 7), Margin = new Thickness(0, 8, 0, 0), IsVisible = false };
    private readonly TextBlock accountsText = new() { Foreground = new SolidColorBrush(Color.Parse("#8F5400")), FontSize = 13, FontWeight = FontWeight.SemiBold, TextWrapping = TextWrapping.Wrap };
    private readonly TextBlock notFound = BellTheme.Text(LinuxStrings.MainWindow_notFound_1, 13, BellTheme.Muted, margin: new Thickness(24, 16));
    private readonly TextBlock onlineSummary = new() { FontSize = 14, Foreground = BellTheme.Muted };
    private readonly TextBlock ownerName = new() { FontSize = 14, Foreground = BellTheme.Muted, MaxWidth = 140, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(6, 0, 0, 0) };
    private readonly Button[] nav;

    // ---- conversation ----
    private readonly Grid conversationArea = new();
    private readonly Border pageArea = new() { Background = BellTheme.ConversationBackground, IsVisible = false };
    private readonly ScrollViewer messageScroll = new() { VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled };
    private readonly NewestColumn messageColumn = new();
    private MessageWindow shown = null!; // the rows the list draws (BuildConversation)
    private StackPanel? messageStack;
    private readonly Border queueStrip = new() { Background = BellTheme.QueueFill, CornerRadius = new CornerRadius(16), Padding = new Thickness(14, 9.5), IsVisible = false };
    private readonly StackPanel queueRows = new();
    private readonly StackPanel welcome = new() { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center, MaxWidth = 450, Margin = new Thickness(30) };
    private readonly Spinner loadingSpinner = new(BellTheme.Muted, 20) { VerticalAlignment = VerticalAlignment.Top, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 90, 0, 0), IsVisible = false };
    private readonly StackPanel emptyConversation = new() { VerticalAlignment = VerticalAlignment.Top, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(30, 100, 30, 0), IsVisible = false };
    private readonly AvatarTile emptyAvatar = new() { Width = 72, Height = 72, HorizontalAlignment = HorizontalAlignment.Center };
    private readonly TextBlock emptyTitle = BellTheme.Text("", 18, BellTheme.Ink, FontWeight.SemiBold, new Thickness(0, 13, 0, 0));
    private readonly StackPanel failedConversation = new() { VerticalAlignment = VerticalAlignment.Top, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(30, 60, 30, 0), IsVisible = false };
        private readonly Button latest = new() { Classes = { "plain" }, Content = Icons.Draw(Icons.ArrowDown, 20, Brushes.White, thickness: 2.2), Width = 40, Height = 40, Padding = default, CornerRadius = new CornerRadius(20), HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(0, 0, 12, 12), Background = BellTheme.ProminentFill, Foreground = Brushes.White, IsVisible = false };
    private readonly SeatLaunchBar seatLaunchBar = new();
    private readonly SeatApprovalBar seatApprovalBar = new();
    private readonly Button exportButton, workspaceButton;
    private readonly Border stopNoticeBox = new() { CornerRadius = new CornerRadius(16), Padding = new Thickness(14), Margin = new Thickness(0, 0, 0, 8), Background = BellTheme.QueueFill, IsVisible = false };
    private readonly TextBlock stopNoticeText = new() { FontSize = 14, TextWrapping = TextWrapping.Wrap };
    private readonly TextBlock sendError = new() { Foreground = BellTheme.Red, FontSize = 14, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 8), IsVisible = false };
    private readonly StackPanel attachments = new() { Orientation = Orientation.Horizontal };
    private readonly ScrollViewer attachmentScroll;
    private readonly ReplyTargetButton replyTarget;
    // Reply (conversation reply.md): the message picked for the next send; × drops it.
    private readonly TextBlock quoteBarName = new() { FontSize = 13, FontWeight = FontWeight.Bold, Foreground = BellTheme.Violet, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly TextBlock quoteBarText = new() { FontSize = 14, Foreground = BellTheme.Muted, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly Border quoteBar = new() { Background = new SolidColorBrush(Color.FromArgb(166, 0xE8, 0xE0, 0xFF)), CornerRadius = new CornerRadius(16), Padding = new Thickness(14, 6, 6, 6), Margin = new Thickness(0, 0, 0, 8), IsVisible = false };
    private string? shownQuoteId;
    private readonly TextBlock conversationTitle = new() { FontSize = 16, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Ink, Margin = new Thickness(20, 0, 160, 0), VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Left, TextTrimming = TextTrimming.CharacterEllipsis, IsVisible = false };
    private readonly TextBox composer = new() { Classes = { "bare" }, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 24, MaxHeight = 124, FontSize = 18, Margin = new Thickness(0, 8), PlaceholderText = LinuxStrings.MainWindow_composer_1 };
    private readonly Button attach, stopCurrent, send;

    // ---- status band, startup, overlays ----
    private readonly Border errorStrip = new() { Background = BellTheme.BandFill, Padding = new Thickness(8), IsVisible = false };
    private readonly TextBlock connectionError = new() { TextAlignment = TextAlignment.Center, VerticalAlignment = VerticalAlignment.Center, Foreground = BellTheme.Red, TextWrapping = TextWrapping.Wrap, FontSize = 12 };
    private readonly TextBlock actionError = new() { TextAlignment = TextAlignment.Center, Foreground = BellTheme.Red, TextWrapping = TextWrapping.Wrap, FontSize = 12 };
    private readonly Button reconnect, changeServer;
    private readonly Border startupHost = new() { IsVisible = false };
    private readonly Grid deletedLayer = new() { Background = new SolidColorBrush(Color.Parse("#66000000")), IsVisible = false };
    private readonly Grid sheet = new() { Background = new SolidColorBrush(Color.Parse("#66000000")), IsVisible = false, Focusable = true };
    private readonly Border sheetFrame = new();
    private readonly TextBlock sheetTitle = new() { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, FontSize = 15, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Ink };
    private readonly ContentControl sheetHost = new();
    private readonly GoalPill goalPill = new();
    private readonly WorkingLine workingLine = new();
    private readonly SeatControlBar seatControlBar = new();
    private readonly Grid galleryHost = new() { Background = Brushes.Black, IsVisible = false, Focusable = true };
    private IInputElement? focusBeforeGallery;
    // The open settings page (hosted content of a never-shown EditorWindow) and its notification switch; the notification delivery port supplies its own switch.
    private SettingsWindow? settingsPage;

    public MainWindow(LinuxWorkspace model, bool persistPlacement = true, SettingsStore? settings = null, DesktopNotifications? notifications = null, ISessionTokenStore? tokens = null, DesktopAccessSession? access = null)
    {
        this.access = access; this.tokens = tokens ?? new MemorySessionTokenStore(); this.model = model; settingsStore = settings ?? new SettingsStore(SettingsStore.UserDirectory); this.notifications = notifications;
        model.ThisPc = new NoThisPc(); // 16c reads the Windows OpenSSH host-key path
        Title = "BellTeam"; Width = 1280; Height = 820; MinWidth = 900; MinHeight = 640;
        Icon = new WindowIcon(EmbeddedAsset.Open("BellTeam.png"));
        addMenu = BuildAddMenu();
        updateBadge = BuildUpdateBadge();
        // The Approval Box client of this PC (client-v0.5.md): /v1 now, the device session when the server says peer_channel; the server decides, no flag.
        approvalBox = new LinuxApprovalBoxDevice(SettingsStore.UserDirectory, () => [.. model.Bots.Select(bot => (bot.Id, bot.DisplayName))]);
        approvals = new ApprovalsHub(model, approvalBox.Source); approvalBox.Attach(approvals); approvalsEntry = BuildApprovalsEntry(); approvals.Changed += UpdateApprovalsEntry;
        clearSearch = Flat(Icons.Close, 12, LinuxStrings.MainWindow_MainWindow_1, () => { model.Search = ""; search.Text = ""; search.Focus(); }); clearSearch.IsVisible = false;
        exportButton = BuildExport(); workspaceButton = BuildWorkspace();
        attach = CircleOrFlat(Icons.Paperclip, 22, BellTheme.Violet, LinuxStrings.MainWindow_MainWindow_2, AttachAsync, LinuxStrings.MainWindow_MainWindow_3);
        stopCurrent = Circle(BellTheme.Red, LinuxStrings.MainWindow_MainWindow_4, () => _ = model.StopCurrentAsync(), LinuxStrings.MainWindow_MainWindow_4);
        stopCurrent.Content = new Border { Width = 13, Height = 13, CornerRadius = new CornerRadius(2.5), Background = Brushes.White };
        send = Circle(BellTheme.Violet, LinuxStrings.MainWindow_MainWindow_6, () => _ = model.SendAsync(), LinuxStrings.MainWindow_MainWindow_7); send.Content = Icons.Draw(Icons.Send, 20, Brushes.White, thickness: 2.4);
        replyTarget = new ReplyTargetButton(model);
        reconnect = StripButton(LinuxStrings.MainWindow_MainWindow_8, () => { if (model.Server.Length != 0) { ShowConversation(); _ = ConnectAsync(model.Server); } });
        changeServer = StripButton(LinuxStrings.MainWindow_MainWindow_9, OpenConnectionSettings);
        attachmentScroll = new ScrollViewer { VerticalScrollBarVisibility = ScrollBarVisibility.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, Content = attachments, IsVisible = false };
        nav = [];
        var navButtons = new List<Button>();
        Content = BuildRoot(navButtons);
        nav = navButtons.ToArray();
        WireModel(); UpdateAll(); approvals.ReadLinks();
        AddHandler(KeyDownEvent, WindowKeyDown, RoutingStrategies.Tunnel);
        // The separate windows read through this workspace, so they end with the main window.
        Closed += (_, _) => { _ = approvalBox?.DisposeAsync(); CancelStartupRetry(); shown.Detach(); CloseGallery(); CloseSheet(); CloseMemberWindows(); LatticeWindow.Current?.Close(); WorkGraphWindow.Current?.Close(); ApprovalsWindow.Current?.Close(); approvals.Dispose(); (startupHost.Child as IDisposable)?.Dispose(); };
        // Mac scenePhase .active: coming back to the window reads the goals again.
        model.Paid = () => !AccountCheck();
        LinuxAccountStore.Revoked += () => Avalonia.Threading.Dispatcher.UIThread.Post(() => _ = StartAfterAccountAsync(model.Server, forceGate: true));
        Activated += (_, _) => { goalPill.Reload(); (pageArea.Child as GoalsPage)?.Reload(); LinuxAccountStore.NoteForeground(); if (!startupHost.IsVisible && model.Connected) _ = SyncRoleAsync(); };
        if (persistPlacement) RestorePlacement();
    }

    // ---- construction ----
    private static Button Flat(string icon, double size, string name, Action click, IBrush? stroke = null)
    {
        var button = new Button { Classes = { "plain" }, Background = Brushes.Transparent, Padding = new Thickness(2), Content = Icons.Draw(icon, size, stroke ?? BellTheme.Muted) };
        AutomationProperties.SetName(button, name); ToolTip.SetTip(button, name); button.Click += (_, _) => click(); return button;
    }
    private static Button CircleOrFlat(string icon, double size, IBrush stroke, string name, Func<Task> click, string tip)
    {
        var button = new Button { Classes = { "plain" }, Background = Brushes.Transparent, Width = 40, Height = 40, Padding = default, Margin = new Thickness(0, 0, 12, 0), VerticalAlignment = VerticalAlignment.Bottom, HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, Content = Icons.Draw(icon, size, stroke) };
        AutomationProperties.SetName(button, name); ToolTip.SetTip(button, tip); button.Click += async (_, _) => await click(); return button;
    }
    private static Button Circle(IBrush fill, string name, Action click, string tip)
    {
        var button = new Button { Classes = { "plain" }, Background = fill, Width = 38, Height = 38, Padding = default, CornerRadius = new CornerRadius(19), Margin = new Thickness(0, 0, 0, 1), VerticalAlignment = VerticalAlignment.Bottom, HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center };
        AutomationProperties.SetName(button, name); ToolTip.SetTip(button, tip); button.Click += (_, _) => click(); return button;
    }
    private static Button StripButton(string text, Action click)
    {
        var button = new Button { Classes = { "plain" }, Content = text, Margin = new Thickness(8, 0, 0, 0), Padding = new Thickness(10, 2), FontSize = 12, FontWeight = FontWeight.Normal, Background = Brushes.White, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1), Foreground = BellTheme.Violet, IsVisible = false };
        AutomationProperties.SetName(button, text); button.Click += (_, _) => click(); return button;
    }

    private Control BuildRoot(List<Button> navButtons)
    {
        var main = new Grid { ColumnDefinitions = new ColumnDefinitions("340,5,*,0") };
        var sidebar = BuildSidebar(navButtons);
        main.ColumnDefinitions[0].MinWidth = 320; main.ColumnDefinitions[0].MaxWidth = 420;
        main.Children.Add(sidebar);
        var splitter = new GridSplitter { Width = 5, Background = Brushes.Transparent, ResizeDirection = GridResizeDirection.Columns, ResizeBehavior = GridResizeBehavior.PreviousAndNext }; AutomationProperties.SetName(splitter, LinuxStrings.MainWindow_BuildRoot_1);
        Grid.SetColumn(splitter, 1); main.Children.Add(splitter);
        BuildConversation();
        Grid.SetColumn(conversationArea, 2); Grid.SetColumn(pageArea, 2); Grid.SetColumnSpan(pageArea, 2); main.Children.Add(conversationArea); main.Children.Add(pageArea);
        AddInspector(main);
        // Mac bottom banner (safeAreaInset): a centred red caption on material. Linux keeps 再接続 and 接続先 next to it.
        var buttons = new StackPanel { Orientation = Orientation.Horizontal }; DockPanel.SetDock(buttons, Dock.Right); buttons.Children.Add(changeServer); buttons.Children.Add(reconnect);
        var stripTop = new DockPanel { Children = { buttons, connectionError } };
        errorStrip.Child = new StackPanel { Children = { stripTop, actionError } };
        Grid.SetRow(errorStrip, 1);
        // Sheet: Mac bellEditorSheet, min 720x540, ideal 820x680, shrinks to fit the window.
        sheetClose.Click += (_, _) => CloseFromSheetHeader(); sheetSaveButton.Click += (_, _) => { if (sheetSave is { CanSave: true } save) _ = save.SaveAsync(); };
        var header = new Grid { Height = 52, Background = new SolidColorBrush(Color.Parse("#F2F2F7")), Children = { sheetClose, sheetSaveButton, sheetTitle } };
        var line = new Border { Height = 1, Background = new SolidColorBrush(Color.Parse("#E6E6EB")) };
        DockPanel.SetDock(header, Dock.Top); DockPanel.SetDock(line, Dock.Top);
        sheetFrame.Margin = new Thickness(24); sheetFrame.MinWidth = 720; sheetFrame.MinHeight = 540; sheetFrame.MaxWidth = 820; sheetFrame.MaxHeight = 680; sheetFrame.Background = new SolidColorBrush(Color.Parse("#F2F2F7")); sheetFrame.CornerRadius = new CornerRadius(14); sheetFrame.ClipToBounds = true; sheetFrame.BoxShadow = BoxShadows.Parse("0 8 30 0 #40000000");
        sheetFrame.Child = new DockPanel { Children = { header, line, sheetHost } };
        sheet.Children.Add(sheetFrame);
        var root = new Grid { RowDefinitions = new RowDefinitions("*,Auto"), Background = BellTheme.Canvas };
        Grid.SetRowSpan(startupHost, 2); Grid.SetRowSpan(sheet, 2); Grid.SetRowSpan(galleryHost, 2); Grid.SetRowSpan(cropSheet, 2); Grid.SetRowSpan(deletedLayer, 2);
        root.Children.Add(main); root.Children.Add(errorStrip); root.Children.Add(startupHost); root.Children.Add(sheet); root.Children.Add(cropSheet); root.Children.Add(galleryHost); root.Children.Add(deletedLayer);
        return root;
    }


    private Button BuildAddMenu()
    {
        var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12, Children = { Icons.Draw(Icons.PlusCircle, 20, BellTheme.Ink), Icons.Draw(Icons.ChevronDown, 12, BellTheme.Ink) } };
        var button = new Button { Classes = { "plain" }, Background = new SolidColorBrush(Color.Parse("#1F767680")), Padding = new Thickness(12, 6), Foreground = BellTheme.Ink, VerticalAlignment = VerticalAlignment.Center, Content = content };
        AutomationProperties.SetName(button, LinuxStrings.MainWindow_BuildAddMenu_1); ToolTip.SetTip(button, LinuxStrings.MainWindow_BuildAddMenu_1);
        var addMember = new MenuItem { Header = LinuxStrings.MainWindow_Inspector_ShowMemberSheet_1 }; addMember.Click += (_, _) => ShowMemberSheet();
        var addRoom = new MenuItem { Header = LinuxStrings.MainWindow_BuildAddMenu_4 }; addRoom.Click += (_, _) => ShowRoomSheet(null);
        button.Flyout = new MenuFlyout { Items = { addMember, addRoom }, Placement = PlacementMode.BottomEdgeAlignedRight };
        return button;
    }

    // Mac UpdateBadge: a violet arrow disc on a pale violet capsule, only while an update exists.
    private Button BuildUpdateBadge()
    {
        var disc = new Grid { Width = 18, Height = 18, Children = { new Avalonia.Controls.Shapes.Ellipse { Fill = BellTheme.Violet }, Icons.Draw(UpdateIcons.ArrowDown, 10, Brushes.White, thickness: 3.2) } };
        ((Control)disc.Children[1]).HorizontalAlignment = HorizontalAlignment.Center;
        var button = new Button { Classes = { "plain" }, Background = new SolidColorBrush(Color.Parse("#E4DDFB")), Padding = new Thickness(6), CornerRadius = new CornerRadius(99), VerticalAlignment = VerticalAlignment.Center, IsVisible = false, Content = disc, Name = "update-badge" };
        AutomationProperties.SetName(button, LinuxStrings.MainWindow_BuildUpdateBadge_1); ToolTip.SetTip(button, LinuxStrings.MainWindow_BuildUpdateBadge_2); button.Click += (_, _) => ShowUpdates();
        return button;
    }

    private Control BuildSidebar(List<Button> navButtons)
    {
        var titleRow = new DockPanel { Margin = new Thickness(2, 0, 0, 20) };
        DockPanel.SetDock(addMenu, Dock.Right); titleRow.Children.Add(addMenu);
        titleRow.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, Children = { new Border { Width = 28, Height = 28, CornerRadius = new CornerRadius(7), ClipToBounds = true, VerticalAlignment = VerticalAlignment.Center, Child = new Image { Source = EmbeddedAsset.Icon(56), Stretch = Stretch.UniformToFill } }, new TextBlock { Text = "BellTeam", FontSize = 22, FontWeight = FontWeight.Bold, VerticalAlignment = VerticalAlignment.Center }, updateBadge } });
        var searchRight = new Grid { Children = { searchHint, clearSearch } }; DockPanel.SetDock(searchRight, Dock.Right);
        var magnifier = Icons.Draw(Icons.Search, 18, BellTheme.Muted); magnifier.Margin = new Thickness(0, 0, 8, 0); DockPanel.SetDock(magnifier, Dock.Left);
        AutomationProperties.SetName(search, LinuxStrings.MainWindow_search_1); ToolTip.SetTip(search, LinuxStrings.MainWindow_BuildSidebar_2);
        search.TextChanged += (_, _) => { var text = search.Text ?? ""; clearSearch.IsVisible = text.Length != 0; searchHint.IsVisible = text.Length == 0; if (model.Search != text) model.Search = text; };
        var searchBox = new Border { Background = new SolidColorBrush(Color.Parse("#EFFFFFFF")), CornerRadius = new CornerRadius(10), Padding = new Thickness(11, 9), Child = new DockPanel { Children = { searchRight, magnifier, search } } };
        accountsBanner.Child = accountsText; AutomationProperties.SetName(accountsBanner, LinuxStrings.MainWindow_BuildSidebar_3);
        var top = new StackPanel { Margin = new Thickness(18, 20, 18, 10), Children = { titleRow, searchBox, accountsBanner, approvalsEntry } };
        DockPanel.SetDock(top, Dock.Top);

        // Footer: 予定 and 設定 at the ends, ゴール, 相関図 and 工程表 spaced between (Mac footer). 予定, ゴール and 設定 open an empty placeholder page in this stage.
        var footerRow = new WrapPanel { HorizontalAlignment = HorizontalAlignment.Center, ItemSpacing = 10 };   // long labels wrap to a second row instead of clipping 設定
        void Add(Button button) { button.IsEnabled = false; footerRow.Children.Add(button); navButtons.Add(button); }
        Add(NavButton(Icons.Calendar, LinuxStrings.MainWindow_BuildSidebar_4, LinuxStrings.MainWindow_BuildSidebar_5, ShowSchedules));
        Add(NavButton(Icons.Target, LinuxStrings.GoalViews_Render_3, LinuxStrings.MainWindow_BuildSidebar_7, ShowGoals));
        Add(NavButton(GraphIcon.Draw(18, BellTheme.Ink), LinuxStrings.MainWindow_BuildSidebar_8, LinuxStrings.MainWindow_BuildSidebar_9, () => ShowWorkGraph()));
        Add(NavButton(LatticeLook.Icon(LatticeLook.ListGlyph, 18, LatticeLook.Ink), LinuxStrings.LatticeWindow_LatticeWindow_1, LinuxStrings.MainWindow_BuildSidebar_11, () => ShowLattice()));
        Add(NavButton(Icons.Gear, LinuxStrings.FeatureEditor_InitializeAsync_5, LinuxStrings.MainWindow_BuildSidebar_13, () => ShowSettings()));
        var summaryRow = new DockPanel { Margin = new Thickness(4, 0), Children = { ownerName, new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center, Children = { new Avalonia.Controls.Shapes.Ellipse { Width = 6, Height = 6, Fill = BellTheme.Mint, Margin = new Thickness(0, 0, 7, 0) }, onlineSummary } } } };
        DockPanel.SetDock(ownerName, Dock.Right);
        var footer = new StackPanel { Margin = new Thickness(14), Children = { new Border { BorderBrush = BellTheme.Line, BorderThickness = new Thickness(0, 1, 0, 0), Padding = new Thickness(0, 8), Child = footerRow }, summaryRow } };
        DockPanel.SetDock(footer, Dock.Bottom);

        notFound.IsVisible = false; notFound.VerticalAlignment = VerticalAlignment.Top; notFound.IsHitTestVisible = false;
        var listArea = new Grid { Children = { new ScrollViewer { HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Content = list }, notFound } };
        AutomationProperties.SetName(list, LinuxStrings.MainWindow_BuildSidebar_14);
        return new Border { Background = BellTheme.SidebarFill, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(0, 0, 1, 0), Child = new DockPanel { Children = { top, footer, listArea } } };
    }
    private static Button NavButton(string icon, string text, string tip, Action click) => NavButton(Icons.Draw(icon, 18, BellTheme.Ink, thickness: 1.6), text, tip, click);
    private static Button NavButton(Control icon, string text, string tip, Action click)
    {
        var button = new Button { Classes = { "plain" }, Background = Brushes.Transparent, Foreground = BellTheme.Ink, FontSize = 14, FontWeight = FontWeight.Normal, Padding = new Thickness(2, 9), Content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 5, Children = { icon, new TextBlock { Text = text, VerticalAlignment = VerticalAlignment.Center } } } };
        AutomationProperties.SetName(button, text); ToolTip.SetTip(button, tip); button.Click += (_, _) => click(); return button;
    }
    private Button BuildWorkspace()
    {
        var button = new Button { Classes = { "plain" }, Width = 38, Height = 38, Padding = default, CornerRadius = new CornerRadius(19), Background = BellTheme.Violet, HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, Content = Icons.Draw(Icons.Window, 20, Brushes.White) };
        AutomationProperties.SetName(button, LinuxStrings.Workspace_Title); ToolTip.SetTip(button, LinuxStrings.Workspace_Title); button.Click += async (_, _) => await WorkspacePanel.OpenAsync(model, null); return button;
    }
    private Button BuildExport()
    {
        // Mac window toolbar button: a violet filled circle with a white glyph.
        var button = new Button { Classes = { "plain" }, Width = 38, Height = 38, Padding = default, CornerRadius = new CornerRadius(19), Background = BellTheme.Violet, HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, Content = Icons.Draw(Icons.Export, 20, Brushes.White) };
        AutomationProperties.SetName(button, LinuxStrings.MainWindow_BuildExport_1); ToolTip.SetTip(button, LinuxStrings.MainWindow_BuildExport_1); button.Click += async (_, _) => await ExportAsync(); return button;
    }

    private void BuildConversation()
    {
        conversationArea.Background = BellTheme.ConversationBackground; conversationArea.RowDefinitions = new RowDefinitions("Auto,*,Auto");
        // Mac shows no avatar+name row here: the window title says BellTeam and the toolbar band only carries the corner button.
        // The seat's launch notice and its tool approvals share the strip under the toolbar band; it is added last so the approval buttons are above the messages.
        seatApprovalBar.Attach(model); seatLaunchBar.Attach(model, () => this);
        var topNotices = new StackPanel { VerticalAlignment = VerticalAlignment.Top, Children = { seatLaunchBar, seatApprovalBar } }; Grid.SetRow(topNotices, 1);

        shown = new MessageWindow(model.Messages); messageColumn.Rows = shown;
        // A trim on the way back waits for the layout pass that reported it.
        messageColumn.FollowingChanged += () => { if (!messageColumn.Following) shown.SetFollowing(false); else Dispatcher.UIThread.Post(() => shown.SetFollowing(messageColumn.Following)); };
        shown.CollectionChanged += (_, _) => messageColumn.LayoutChanging();
        var messages = new ItemsControl { ItemsSource = shown, ItemTemplate = new Avalonia.Controls.Templates.FuncDataTemplate<MessageItem>((item, _) => new MessageCard(item, model, Select)) };
        // Mac queueStrip: one line per running or queued delivery; in a room each member's line has its own stop button.
        queueStrip.Child = queueRows; AutomationProperties.SetName(queueStrip, LinuxStrings.MainWindow_BuildConversation_1);
        var stack = new StackPanel { VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(18, 20, 18, 18), Children = { messages, queueStrip } };
        messageColumn.Children.Add(stack); messageScroll.Content = messageColumn; AutomationProperties.SetName(messageScroll, LinuxStrings.MainWindow_BuildConversation_2);
        Grid.SetRow(messageScroll, 1);
        messageStack = stack;
        messageScroll.PropertyChanged += (_, args) => { if (args.Property == ScrollViewer.ViewportProperty) { messageColumn.MinHeight = messageScroll.Viewport.Height; FillScreen(); } };
        stack.PropertyChanged += (_, args) => { if (args.Property == BoundsProperty) FillScreen(); };
        messageScroll.ScrollChanged += async (_, args) =>
        {
            ShowLatestButton();
            NoteScrollUp(args);
            messageColumn.FillBelow(messageScroll);
            await PrefetchOlderAsync();
        };
        model.ScrollToBottom += force =>
        {
            // a471-open-newest-linux: opening and sending ask to be at the newest; the column then lays out from the newest row (NewestColumn). A row that arrives while the reader reads older ones only lights the button.
            if (force) { shown.ShowNewest(); messageColumn.FollowNewest(); }
            else if (!messageColumn.Following) { unreadNew = true; ShowLatestButton(); }
        };
        model.ScrollToMessage += (id, quote) => Dispatcher.UIThread.Post(() => ScrollToMessageRow(id, quote), DispatcherPriority.Background);
        var cancelQuote = new Button { Classes = { "plain" }, Width = 32, Height = 32, Padding = default, CornerRadius = new CornerRadius(16), Background = Brushes.Transparent, HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, Margin = new Thickness(8, 0, 0, 0), Content = Icons.Draw(Icons.Close, 12, BellTheme.Muted, thickness: 2.2) };
        AutomationProperties.SetName(cancelQuote, LinuxStrings.MainWindow_BuildConversation_3); ToolTip.SetTip(cancelQuote, LinuxStrings.MainWindow_BuildConversation_3); cancelQuote.Click += (_, _) => { model.CancelQuote(); composer.Focus(); };
        Grid.SetColumn(cancelQuote, 1);
        quoteBar.Child = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), Children = { new StackPanel { VerticalAlignment = VerticalAlignment.Center, Children = { quoteBarName, quoteBarText } }, cancelQuote } };
        AutomationProperties.SetName(quoteBar, LinuxStrings.MainWindow_BuildReplyTarget_1);
        DragDrop.SetAllowDrop(messageScroll, true); messageScroll.AddHandler(DragDrop.DragOverEvent, ImagesDragOver); messageScroll.AddHandler(DragDrop.DropEvent, ImagesDrop);

        welcome.Children.Add(Icons.Draw(Icons.Chat, 56, BellTheme.Violet, thickness: 1.4)); ((Control)welcome.Children[0]).HorizontalAlignment = HorizontalAlignment.Center; ((Control)welcome.Children[0]).Margin = new Thickness(0, 0, 0, 18);
        var welcomeTitle = BellTheme.Text(LinuxStrings.MainWindow_BuildConversation_6, 29, BellTheme.Ink, FontWeight.Bold); welcomeTitle.TextAlignment = TextAlignment.Center; welcome.Children.Add(welcomeTitle);
        var welcomeNote = BellTheme.Text(LinuxStrings.MainWindow_BuildConversation_7, 16, BellTheme.Muted, margin: new Thickness(0, 14, 0, 0)); welcomeNote.TextAlignment = TextAlignment.Center; welcome.Children.Add(welcomeNote);
        welcome.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 30, 0, 0), Spacing = 25, Children = { BellTheme.Text(LinuxStrings.MainWindow_BuildConversation_8, 14, BellTheme.Muted), BellTheme.Text(LinuxStrings.MainWindow_BuildConversation_9, 14, BellTheme.Muted) } });
        Grid.SetRow(welcome, 1); Grid.SetRow(loadingSpinner, 1); Grid.SetRow(emptyConversation, 1); Grid.SetRow(failedConversation, 1); Grid.SetRow(latest, 1);
        emptyConversation.Children.Add(emptyAvatar); emptyConversation.Children.Add(emptyTitle);
        var emptyNote = BellTheme.Text(LinuxStrings.MainWindow_BuildConversation_10, 15, BellTheme.Muted, margin: new Thickness(0, 13, 0, 0)); emptyNote.TextAlignment = TextAlignment.Center; emptyConversation.Children.Add(emptyNote);
        var failedIcon = Icons.Draw(Icons.Warning, 36, BellTheme.Muted, thickness: 1.5); failedIcon.HorizontalAlignment = HorizontalAlignment.Center; failedConversation.Children.Add(failedIcon);
        var failedTitle = BellTheme.Text(LinuxStrings.MainWindow_BuildConversation_11, 18, BellTheme.Ink, FontWeight.SemiBold, new Thickness(0, 12, 0, 0)); failedTitle.TextAlignment = TextAlignment.Center; failedConversation.Children.Add(failedTitle);
        var failedNote = BellTheme.Text(LinuxStrings.MainWindow_BuildConversation_12, 15, BellTheme.Muted, margin: new Thickness(0, 8, 0, 0)); failedNote.TextAlignment = TextAlignment.Center; failedConversation.Children.Add(failedNote);
        var reload = new Button { Classes = { "plain" }, Content = LinuxStrings.MainWindow_BuildConversation_13, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 16, 0, 0), Background = Brushes.White, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1), Foreground = BellTheme.Violet };
        AutomationProperties.SetName(reload, LinuxStrings.MainWindow_BuildConversation_13); reload.Click += async (_, _) => { if (model.Selected is { } entry) await model.SelectAsync(entry); }; failedConversation.Children.Add(reload);
        latest.Click += (_, _) => { unreadNew = false; shown.ShowNewest(); messageColumn.FollowNewest(); latest.IsVisible = false; };

        // Composer band (Mac composer): notices and attachments sit above the reply target and the input.
        stopNoticeBox.Child = stopNoticeText; AutomationProperties.SetName(stopNoticeBox, LinuxStrings.MainWindow_BuildConversation_16);
        composer.AddHandler(KeyDownEvent, ComposerKeyDown, RoutingStrategies.Tunnel);
        composer.TextChanged += (_, _) => { if (syncingComposer) return; syncingComposer = true; try { model.DraftText = composer.Text ?? ""; } finally { syncingComposer = false; } };
        AutomationProperties.SetName(composer, LinuxStrings.MainWindow_BuildConversation_17); ToolTip.SetTip(composer, LinuxStrings.MainWindow_BuildConversation_18);
        DragDrop.SetAllowDrop(composer, true); composer.AddHandler(DragDrop.DragOverEvent, ImagesDragOver); composer.AddHandler(DragDrop.DropEvent, ImagesDrop);
        var input = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto,Auto") };
        composer.VerticalAlignment = VerticalAlignment.Bottom; composer.Margin = new Thickness(0, 8, 12, 8);
        Grid.SetColumn(composer, 1); Grid.SetColumn(stopCurrent, 2); Grid.SetColumn(send, 3); stopCurrent.Margin = new Thickness(0, 0, 12, 1);
        input.Children.Add(attach); input.Children.Add(composer); input.Children.Add(stopCurrent); input.Children.Add(send);
        var pill = new Border { Background = BellTheme.Canvas, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(24), Padding = new Thickness(8, 5), Child = input };
        var band = new Border { Background = BellTheme.BandFill, Child = new StackPanel { Margin = new Thickness(15, 11, 15, 8), Children = { stopNoticeBox, sendError, attachmentScroll, replyTarget, new SeatTargetLine(model), quoteBar, workingLine, pill, goalPill, seatControlBar } } };
        Grid.SetRow(band, 2);
        conversationArea.Children.Add(new StackPanel { Children = { new Panel { Height = 52, Children = { conversationTitle } }, new SeatTabBar(model) } });
        conversationArea.Children.Add(messageScroll); conversationArea.Children.Add(welcome); conversationArea.Children.Add(loadingSpinner); conversationArea.Children.Add(emptyConversation); conversationArea.Children.Add(failedConversation); conversationArea.Children.Add(latest); conversationArea.Children.Add(band); conversationArea.Children.Add(topNotices);
    }

    // ---- model wiring ----
    private void WireModel()
    {
        model.PropertyChanged += (_, args) => { if (Dispatcher.UIThread.CheckAccess()) ModelChanged(args.PropertyName); else Dispatcher.UIThread.Post(() => ModelChanged(args.PropertyName)); };
        model.Entries.CollectionChanged += (_, _) => QueueListRebuild();
        model.Messages.CollectionChanged += (_, _) => UpdateWelcome();
        MarkdownView.LinkFailed = message => model.ReportActionError(message);
        MarkdownView.OpenPath = path => _ = WorkspacePanel.OpenAsync(model, path); WorkspacePanel.AutoOpenBrowser(model);
        // These events come from the connection's thread.
        model.UpdatesChanged += () => Dispatcher.UIThread.Post(() => _ = RefreshUpdateNoticeAsync());
        if (notifications is not null) notifications.PropertyChanged += (_, args) => { if (args.PropertyName == nameof(DesktopNotifications.Error) && notifications.Error is { } error) Dispatcher.UIThread.Post(() => model.ReportActionError(error)); };
        model.MessageArrived += message => Dispatcher.UIThread.Post(async () =>
        {
            if (notifications?.Enabled != true || IsActive && conversationArea.IsVisible && model.Selected?.Target == message.Target) return;
            await notifications.NotifyAsync(message);
            if (!notifications.Enabled) model.ReportActionError(notifications.Status);
        });
    }
    private void ModelChanged(string? name)
    {
        switch (name)
        {
            case nameof(LinuxWorkspace.NeedsLogin): if (model.NeedsLogin && !connecting) RouteToLogin(); break;
            case nameof(LinuxWorkspace.Connected): UpdateNav(); UpdateGoalBar(); if (model.Connected) _ = RefreshUpdateNoticeAsync(); else { updateBadge.IsVisible = false; CloseMemberWindows(); } break;
            case nameof(LinuxWorkspace.Selected): UpdateSelection(); unreadNew = false; break;
            case nameof(LinuxWorkspace.IsRoom): UpdateComposerBand(); ProfileLayout(); break;
            case nameof(LinuxWorkspace.ScreenVisible): UpdateInspectorPanels(); break;
            case nameof(LinuxWorkspace.Loading) or nameof(LinuxWorkspace.LoadFailed) or nameof(LinuxWorkspace.Title):
                UpdateWelcome();
                // The rows are laid out by the time the background post runs; a failed older read (loadingOlder) does not retry here, only a layout or window change does.
                if (name == nameof(LinuxWorkspace.Loading) && !model.Loading && !loadingOlder) Dispatcher.UIThread.Post(async () => await PrefetchOlderAsync(), DispatcherPriority.Background);
                break;
            case nameof(LinuxWorkspace.HasActivity) or nameof(LinuxWorkspace.ActivityRows) or nameof(LinuxWorkspace.StopEnabled): UpdateQueue(); UpdateWelcome(); UpdateComposerBand(); break;
            case nameof(LinuxWorkspace.CurrentBotCanStop): UpdateComposerBand(); break;
            case nameof(LinuxWorkspace.StopResult): ShowStopResult(); break;
            case nameof(LinuxWorkspace.ConnectionError) or nameof(LinuxWorkspace.ActionError): UpdateStrip(); break;
            case nameof(LinuxWorkspace.DraftText) or nameof(LinuxWorkspace.SendError) or nameof(LinuxWorkspace.CanSend) or nameof(LinuxWorkspace.SendLabel) or nameof(LinuxWorkspace.CanAttach) or nameof(LinuxWorkspace.Attachments) or nameof(LinuxWorkspace.ReplyTargetLabel) or nameof(LinuxWorkspace.Quote): UpdateComposerBand(); break;
            case nameof(LinuxWorkspace.OwnerName) or nameof(LinuxWorkspace.OnlineSummary) or nameof(LinuxWorkspace.AccountsBanner): UpdateSidebarTexts(); if (name == nameof(LinuxWorkspace.OwnerName) && model.Quote is not null) UpdateQuoteBar(); break;
        }
    }
    private void UpdateAll() { UpdateApprovalsEntry(); UpdateNav(); UpdateSelection(); UpdateWelcome(); UpdateQueue(); UpdateComposerBand(); UpdateStrip(); UpdateSidebarTexts(); QueueListRebuild(); }
    private void UpdateNav() { foreach (var button in nav) button.IsEnabled = model.Connected; addMenu.IsEnabled = approvalsEntry.IsEnabled = model.Connected; }
    private void UpdateSidebarTexts()
    {
        onlineSummary.Text = model.OnlineSummary; ownerName.Text = model.OwnerName;
        accountsText.Text = model.AccountsBanner; accountsBanner.IsVisible = model.AccountsBanner.Length != 0;
    }

    private void QueueListRebuild()
    {
        if (listQueued) return;
        listQueued = true; Dispatcher.UIThread.Post(RebuildList, DispatcherPriority.Normal);
    }
    // Rows are reused by their target, so a refresh after each server event does not reload the avatars.
    private void RebuildList()
    {
        listQueued = false;
        var kept = new HashSet<ChatTarget>(); list.Children.Clear();
        foreach (var group in model.Entries.GroupBy(entry => entry.Group))
        {
            var key = SidebarGroups.Key(group.First().Target.IsRoom);
            list.Children.Add(SidebarGroups.Header(key, group.Key, group.Count(), group.Count(entry => entry.SeatApproval is not null), QueueListRebuild, new Thickness(20, 12, 20, 4)));
            foreach (var entry in group)
            {
                if (rows.TryGetValue(entry.Target, out var row)) row.Update(entry); else rows[entry.Target] = row = new ConversationRow(model, entry, Select);
                kept.Add(entry.Target); if (!SidebarGroups.IsFolded(key)) list.Children.Add(row);
            }
        }
        foreach (var target in rows.Keys.Where(target => !kept.Contains(target)).ToArray()) rows.Remove(target);
        notFound.IsVisible = model.Connected && model.Entries.Count == 0;
        UpdateSelection();
    }
    private async void Select(ConversationEntry entry)
    {
        if (model.Selected?.Target == entry.Target && pageArea.IsVisible == false) return;
        if (settingsPage is { CanNavigateAway: false }) { model.ReportActionError(LinuxStrings.MainWindow_Select_1); return; }
        ShowConversation();
        if (model.Selected?.Target != entry.Target) await model.SelectAsync(entry);
    }
    private void UpdateSelection()
    {
        foreach (var (target, row) in rows) row.Classes.Set("selected", model.Selected?.Target == target);
        emptyAvatar.Workspace = model; emptyAvatar.Entry = model.Selected;
        UpdateWelcome(); UpdateComposerBand(); UpdateCorner(); UpdateGoalBar();
    }
    // Mac ChatGoalBar: only a member conversation has the goal capsule.
    private void UpdateGoalBar()
    {
        var botId = model.Connected && model.Selected is { Target: { IsRoom: false } target } ? target.Id : null;
        goalPill.Attach(model, botId, this);
        seatControlBar.Attach(model, botId);
    }
    // Mac toolbar: the export belongs to the conversation, so a page or an empty window shows none.
    // The inspector follows the same rule: it belongs to the conversation and to a selection.
    private void UpdateCorner() { cornerButtons.IsVisible = conversationArea.IsVisible && model.HasSelection; ProfileLayout(); }
    // F17: with the inspector closed nothing else says who the conversation is with, so the top band names it.
    private void UpdateConversationTitle() { conversationTitle.Text = model.Selected?.Name ?? ""; conversationTitle.IsVisible = !inspectorVisible && conversationArea.IsVisible && model.HasSelection; }

    // Mac ConversationContent: spinner while the first read runs, then the empty or failed state when there is nothing (not even a queue line) to show.
    private void UpdateWelcome()
    {
        var empty = model.HasSelection && model.Messages.Count == 0;
        welcome.IsVisible = !model.HasSelection;
        loadingSpinner.IsVisible = empty && model.Loading;
        var idle = empty && !model.Loading && !model.HasActivity;
        emptyConversation.IsVisible = idle && !model.LoadFailed;
        failedConversation.IsVisible = idle && model.LoadFailed;
        emptyTitle.Text = LinuxStrings.MainWindow_UpdateWelcome_1(model.Selected?.Name ?? model.Title);
    }
    private void UpdateQueue()
    {
        workingLine.Set(model.DirectWorkingWord);
        queueStrip.IsVisible = model.IsRoom && model.HasActivity;
        var key = string.Join('\n', model.ActivityRows.Select(row => $"{row.Text}|{row.StopBotId}|{row.Stopping}")) + "|" + model.StopEnabled;
        if (key == queueKey) return;
        queueKey = key; queueRows.Children.Clear();
        foreach (var row in model.ActivityRows)
        {
            var line = new DockPanel { Margin = new Thickness(0, 4.5) };
            if (row.StopBotId is { } id)
            {
                var stop = new Button { Classes = { "plain" }, Content = row.StopLabel, Margin = new Thickness(8, 0, 0, 0), Padding = new Thickness(10, 3), FontSize = 13, FontWeight = FontWeight.Normal, Foreground = BellTheme.Ink, Background = Brushes.White, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1), IsEnabled = model.StopEnabled };
                AutomationProperties.SetName(stop, LinuxStrings.MainWindow_UpdateQueue_1(row.Name)); var name = row.Name; stop.Click += async (_, _) => await model.StopAsync(id, name);
                DockPanel.SetDock(stop, Dock.Right); line.Children.Add(stop);
            }
            var spinner = new Spinner(BellTheme.Violet) { Margin = new Thickness(0, 0, 9, 0) }; DockPanel.SetDock(spinner, Dock.Left); line.Children.Add(spinner);
            line.Children.Add(new TextBlock { Text = row.Text, FontSize = 14, FontWeight = FontWeight.Medium, Foreground = BellTheme.Violet, VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap });
            queueRows.Children.Add(line);
        }
    }
    private void ShowStopResult()
    {
        var notice = model.StopResult;
        stopNoticeBox.IsVisible = notice is not null; stopNoticeText.Text = notice?.Message ?? ""; stopNoticeText.Foreground = notice?.IsError == true ? BellTheme.Red : BellTheme.Violet;
    }
    private void UpdateStrip()
    {
        connectionError.Text = model.ConnectionError ?? ""; connectionError.IsVisible = model.ConnectionError is not null;
        actionError.Text = model.ActionError ?? ""; actionError.IsVisible = model.ActionError is not null;
        errorStrip.IsVisible = model.ConnectionError is not null || model.ActionError is not null;
        reconnect.IsVisible = model.ConnectionError is not null && model.Server.Length != 0; changeServer.IsVisible = model.ConnectionError is not null;
    }
    private void UpdateQuoteBar()
    {
        var quote = model.Quote;
        quoteBar.IsVisible = quote is not null;
        if (quote is null) { shownQuoteId = null; return; }
        var sender = model.QuoteSender(quote) ?? ""; quoteBarName.Text = quote.Part ? LinuxStrings.MainWindow_UpdateQuoteBar_1(sender) : LinuxStrings.MainWindow_UpdateQuoteBar_2(sender); quoteBarText.Text = Timeline.QuoteBody(quote).ReplaceLineEndings(" ");
        if (shownQuoteId != quote.Id) composer.Focus();
        shownQuoteId = quote.Id;
    }
    // A quote tap: the original is loaded (JumpToAsync pages older rows first), so centre its row and pulse it.
    private void ScrollToMessageRow(string id, ReplyReference? quote)
    {
        if (model.Messages.FirstOrDefault(item => item.Message.Id == id) is not { } item) return;
        messageColumn.Reveal(messageScroll, item, quote); ShowLatestButton();
    }
    private void UpdateComposerBand()
    {
        // F17: a 1-on-1 conversation names its recipient in the composer.
        composer.PlaceholderText = model.Selected is { IsMember: true } who ? LinuxStrings.MainWindow_Composer_To_1(who.Name) : LinuxStrings.MainWindow_composer_1;
        if ((composer.Text ?? "") != model.DraftText && !syncingComposer)
        {
            syncingComposer = true;
            try { composer.Text = model.DraftText; composer.CaretIndex = model.DraftText.Length; } finally { syncingComposer = false; }
        }
        sendError.Text = model.SendError ?? ""; sendError.IsVisible = !string.IsNullOrEmpty(model.SendError);
        send.IsEnabled = model.CanSend; attach.IsEnabled = model.CanAttach; stopCurrent.IsEnabled = model.StopEnabled; stopCurrent.IsVisible = model.CurrentBotCanStop;
        AutomationProperties.SetName(send, model.SendLabel);
        replyTarget.Update();
        UpdateQuoteBar();
        var previews = model.Attachments; var key = string.Join('|', previews.Select(item => item.Data.GetHashCode()));
        attachmentScroll.IsVisible = previews.Length != 0;
        if (key == attachmentKey) return;
        attachmentKey = key; attachments.Children.Clear();
        foreach (var item in previews)
        {
            var remove = new Button { Classes = { "plain" }, Width = 18, Height = 18, Padding = default, CornerRadius = new CornerRadius(9), Background = new SolidColorBrush(Color.Parse("#BF21293D")), BorderBrush = Brushes.White, BorderThickness = new Thickness(1.5), HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, -6, -6, 0), HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, Content = Icons.Draw(Icons.Close, 8, Brushes.White, thickness: 3) };
            AutomationProperties.SetName(remove, item.RemoveLabel); ToolTip.SetTip(remove, item.RemoveLabel); var data = item.Data; remove.Click += (_, _) => model.RemoveAttachment(data);
            var tile = Round.Clip(AttachmentTile.Content(item, 60), 12);
            attachments.Children.Add(new Grid { Margin = new Thickness(0, 8, 10, 8), Width = 60, Height = 60, Children = { tile, remove } });
        }
    }

    // ---- actions ----
    private void ShowLatestButton()
    {
        var atBottom = !shown.HasNewer && messageScroll.Extent.Height - messageScroll.Viewport.Height - messageScroll.Offset.Y < 80;
        if (atBottom) unreadNew = false;
        AutomationProperties.SetName(latest, unreadNew ? LinuxStrings.MainWindow_ShowLatestButton_1 : LinuxStrings.MainWindow_latest_1);
        latest.IsVisible = !(atBottom && !unreadNew) && model.HasSelection && model.Messages.Count != 0;
    }
    // a471-scrollback (machine-stream.md "History pages of a long stream", the same spec on every client): older pages are read from the scroll motion, while
    // less than max(1 screen, 2 s of the scroll speed) is drawn above the view; the open reads one only while the drawn rows do not fill one screen (a471-thinking-linux).
    // Fullness is what is drawn (machine-stream.md "Fill rule"): a page of folded rows draws almost nothing but still adds rows, so it does not end the loop; a read that adds no row ends it, and a failed page leaves its error and the next scroll movement asks again.
    private double scrollSpeed; private long lastScrollUp; private bool prefetching;
    // Speed is how fast the view moves up (px/s, smoothed); a move that comes with an extent change is the anchor or a new row, not the Owner's.
    private void NoteScrollUp(ScrollChangedEventArgs args)
    {
        if (args.OffsetDelta.Y >= 0 || args.ExtentDelta.Y != 0 || Math.Abs(messageScroll.Offset.Y - messageColumn.JumpedTo) < 0.5) return;
        var now = Environment.TickCount64; var seconds = Math.Max(0.016, (now - lastScrollUp) / 1000.0);
        scrollSpeed = (ScrollSpeed - args.OffsetDelta.Y / seconds) / 2; lastScrollUp = now;
    }
    // A scroll that stopped half a second ago has no speed.
    private double ScrollSpeed => Environment.TickCount64 - lastScrollUp < 500 ? scrollSpeed : 0;
    // A hidden conversation has no height to fill: it draws and reads nothing until it is shown again.
    private bool CanReadOlder() => model.HasSelection && conversationArea.IsVisible && !pageArea.IsVisible && (shown.HasHidden || model.HasMore && !model.Loading);
    private void FillScreen() => _ = PrefetchOlderAsync();
    private async Task PrefetchOlderAsync()
    {
        if (loadingOlder || prefetching) return;
        prefetching = true;
        try
        {
            while (CanReadOlder() && NeedsOlder())
            {
                var (before, oldest) = (model.Messages.Count + shown.Count, shown.FirstOrDefault()?.Message.Id);
                await LoadOlderPreservingPositionAsync();
                await Dispatcher.UIThread.InvokeAsync(() => { }, DispatcherPriority.Background); // the new rows are laid out and input is handled before the next page
                if (model.Messages.Count + shown.Count == before && shown.FirstOrDefault()?.Message.Id == oldest) break;   // no row was drawn or read
            }
        }
        finally { prefetching = false; }
    }
    // At the newest (the open, nothing scrolled) an older page is read only while the drawn rows do not fill one screen; once the reader scrolls up, the margin rule of the Prefetch applies (machine-stream.md "Fill rule").
    private bool NeedsOlder() => messageColumn.Following
        ? HistoryPaging.NeedsFirstScreen(messageStack?.Bounds.Height ?? 0, messageScroll.Viewport.Height)
        : HistoryPaging.NeedsOlderPage(messageScroll.Offset.Y, messageScroll.Viewport.Height, ScrollSpeed);
    private async Task LoadOlderPreservingPositionAsync()
    {
        if (loadingOlder) return;
        loadingOlder = true; var count = model.Messages.Count;
        // a471-scroll-jump: the rows are added above the view and the scroll view's anchor (each MessageCard registers) keeps the row being looked at where it is, whatever the Owner scrolled while the page was on its way.
        // Rows already read but not yet drawn come first (MessageWindow); the server is asked only when none is hidden.
        try { if (shown.HasHidden) shown.Grow(); else await model.LoadOlderAsync(); messageScroll.UpdateLayout(); }
        finally { loadingOlder = false; }
        if (model.Messages.Count != count) FillScreen();
    }
    private async Task ExportAsync()
    {
        if (model.Selected is not { } entry) return;
        var file = await StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions { SuggestedFileName = $"BellTeam-{entry.Target.Id}.json", DefaultExtension = "json", FileTypeChoices = [new FilePickerFileType(LinuxStrings.MainWindow_ExportAsync_1) { Patterns = ["*.json"] }] });
        if (file?.TryGetLocalPath() is { } path) await model.ExportAsync(path);
    }
    private async Task AttachAsync()
    {
        var files = await StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions { Title = LinuxStrings.MainWindow_MainWindow_2, AllowMultiple = true });
        var paths = files.Select(file => file.TryGetLocalPath()).OfType<string>().ToArray();
        if (paths.Length != 0) await model.AttachFilesAsync(paths);
    }
    private void ImagesDragOver(object? sender, DragEventArgs e)
    {
        if (e.DataTransfer.Contains(DataFormat.File)) { e.DragEffects = model.CanAttach ? DragDropEffects.Copy : DragDropEffects.None; e.Handled = true; }
        // Text or a link dragged in from another app over the conversation becomes a 共有 (the composer keeps taking text as text).
        else if (sender == messageScroll && e.DataTransfer.Contains(DataFormat.Text)) { e.DragEffects = model.Connected ? DragDropEffects.Copy : DragDropEffects.None; e.Handled = true; }
    }
    private async void ImagesDrop(object? sender, DragEventArgs e)
    {
        if (e.DataTransfer.TryGetFiles() is not { } files)
        {
            if (sender == messageScroll && model.Connected && e.DataTransfer.TryGetText() is { } dropped && ShareDrop.Parse(dropped) is { } content) { e.Handled = true; ShowShareSheet(content, [], 0); }
            return;
        }
        e.Handled = true; await model.AttachFilesAsync(files.Select(file => file.TryGetLocalPath()).OfType<string>().ToArray());
    }
    private void ComposerKeyDown(object? sender, KeyEventArgs e)
    {
        // Enter alone sends; Shift+Enter keeps the new line. A conversion confirmed in the IME never reaches this key handler.
        if (e.Key == Key.Enter && e.KeyModifiers == KeyModifiers.None) { e.Handled = true; _ = model.SendAsync(); }
        else if (e.Key == Key.V && e.KeyModifiers == KeyModifiers.Control) { e.Handled = true; _ = PasteAsync(); }
    }
    // A pasted image or image file becomes an attachment; anything else pastes as text.
    private async Task PasteAsync()
    {
        try
        {
            if (Clipboard is { } clipboard && await clipboard.TryGetDataAsync() is { } data)
            {
                using (data)
                {
                    if (await data.TryGetFilesAsync() is { Length: > 0 } files) { await model.AttachFilesAsync(files.Select(file => file.TryGetLocalPath()).OfType<string>().ToArray()); return; }
                    if (await data.TryGetBitmapAsync() is { } bitmap) { model.AttachClipboardImage(bitmap); return; }
                }
            }
        }
        catch (Exception) { model.ReportDraftError(LinuxStrings.MainWindow_PasteAsync_1); return; }
        composer.Paste();
    }
    // ---- the 相関図 and 工程表 windows (Mac openWindow): one each; a second open brings the existing one forward ----
    public WorkGraphWindow? ShowWorkGraph() => ShowSeparate(() => WorkGraphWindow.Open(model, botId => OpenConversationFromWindowAsync(botId, LinuxStrings.MainWindow_ShowWorkGraph_1)));
    internal ApprovalsWindow? ShowApprovals(string? decisionId = null)
    {
        var window = ShowSeparate(() => ApprovalsWindow.Open(approvals, model, (project, card) => ShowLattice()?.OpenCard(project, card),
            (botId, decision) => _ = OpenConversationFromWindowAsync(botId, LinuxStrings.MainWindow_ShowApprovals_1, decision)));
        if (window is not null && decisionId is not null) window.Select(decisionId);
        return window;
    }
    private Button BuildApprovalsEntry()
    {
        var button = new Button { Classes = { "plain" }, Padding = default, Margin = new Thickness(0, 10, 0, 0), HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch, Background = Brushes.Transparent };
        button.Click += (_, _) => ShowApprovals();
        return button;
    }
    private void UpdateApprovalsEntry()
    {
        var view = Approvals.EntryView(approvals.Summary, null);
        var lit = view.Pending > 0; var violet = LatticeLook.Violet;
        var tile = new Border { Width = 34, Height = 34, CornerRadius = new CornerRadius(10), Background = LatticeLook.Brush(violet, lit ? (byte)0x26 : (byte)0x14), Child = LatticeLook.Icon(ApprovalsWindow.Inbox, 19, violet) };
        var texts = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(11, 0, 0, 0), Children = { LatticeLook.Text(LinuxStrings.ApprovalsViews_Toolbar_1, 15, LatticeLook.Ink, FontWeight.SemiBold), LatticeLook.Text(view.Sub, 12, LatticeLook.Muted) } };
        var tail = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center, Spacing = 6 };
        if (view.Urgent) tail.Children.Add(LatticeLook.Icon(ApprovalsWindow.Bolt, 16, LatticeLook.Amber));
        if (lit) tail.Children.Add(LatticeLook.Pill(LatticeLook.Text(view.Pending.ToString(), 12.5, Colors.White, FontWeight.Bold), violet, 0xFF, new Thickness(9, 2, 9, 2)));
        var dock = new DockPanel { Children = { tile, texts } }; DockPanel.SetDock(tile, Dock.Left); DockPanel.SetDock(tail, Dock.Right); dock.Children.Insert(0, tail);
        approvalsEntry.Content = new Border
        {
            CornerRadius = new CornerRadius(14), Padding = new Thickness(10, 8, 12, 8), Background = LatticeLook.Brush(Colors.White, lit ? (byte)0xF2 : (byte)0xA0), Child = dock,
            BorderBrush = LatticeLook.Brush(violet, lit ? (byte)0x90 : (byte)0x00), BorderThickness = new Thickness(lit ? 1.4 : 1), BoxShadow = lit ? new BoxShadows(new BoxShadow { Blur = 20, Color = Color.FromArgb(0x30, violet.R, violet.G, violet.B) }) : default
        };
        Avalonia.Automation.AutomationProperties.SetName(approvalsEntry, view.Label); ToolTip.SetTip(approvalsEntry, LinuxStrings.ApprovalsViews_Toolbar_1);
        approvalsEntry.IsEnabled = model.Connected;
    }
    public LatticeWindow? ShowLattice() => ShowSeparate(() => LatticeWindow.Open(model, botId => OpenConversationFromWindowAsync(botId, LinuxStrings.MainWindow_ShowLattice_1), id => ShowApprovals(id)));
    private T? ShowSeparate<T>(Func<T> open) where T : Window
    {
        if (!model.Connected) return null;
        var window = open();
        if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
        window.Show(); window.Activate();
        return window;
    }
    // A member's chat opens here, as from a notification; the separate window stays.
    // A decision's chat button also writes the decision into that member's composer; nothing is sent.
    private async Task OpenConversationFromWindowAsync(string botId, string missing, ViewDecision? quote = null)
    {
        var entry = model.Conversations.FirstOrDefault(item => item.Target == new ChatTarget(botId, false));
        if (entry is null) { model.ReportActionError(missing); return; }
        var shown = ShowConversation(); Raise();
        if (quote is not null && !shown) return;
        var opening = model.SelectAsync(entry);
        // Written by the member's id once selected, not after the history: the person may be elsewhere by then.
        if (quote is not null) { model.QuoteDecision(entry.Target, quote.Title ?? "", quote.Context); composer.Focus(); composer.CaretIndex = composer.Text?.Length ?? 0; }
        await opening;
    }

    // ---- pages (placeholders in this stage) ----
    // 予定 and ゴール are real pages; each reads its data when opened (Windows ShowSchedules / ShowGoals).
    public void ShowSchedules() { if (!model.Connected) return; var page = new SchedulesPage(model, this); ShowPageContent(page); PageReady = page.InitializeAsync(); }
    public void ShowGoals() { if (!model.Connected) return; var page = new GoalsPage(model, this); ShowPageContent(page); PageReady = page.InitializeAsync(); }
    public Task PageReady { get; private set; } = Task.CompletedTask;
    public Control? CurrentPage => pageArea.Child;
    internal GoalPill GoalBar => goalPill;
    private void ShowPageContent(Control page)
    {
        if (!LeavePage()) { (page as IDisposable)?.Dispose(); return; }
        model.ReturnToProfile(); (pageArea.Child as IDisposable)?.Dispose();
        pageArea.Child = page; pageArea.IsVisible = true; conversationArea.IsVisible = false; UpdateCorner();
    }
    private void ShowPage(string title)
    {
        if (!model.Connected || !LeavePage()) return;
        model.ReturnToProfile();
        var stack = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center, Spacing = 10 };
        stack.Children.Add(BellTheme.Text(title, 29, BellTheme.Ink, FontWeight.Bold)); ((TextBlock)stack.Children[0]).TextAlignment = TextAlignment.Center;
        stack.Children.Add(BellTheme.Text(LinuxStrings.MainWindow_ShowPage_1(title), 16, BellTheme.Muted)); ((TextBlock)stack.Children[1]).TextAlignment = TextAlignment.Center;
        pageArea.Child = stack; pageArea.IsVisible = true; conversationArea.IsVisible = false; UpdateCorner();
    }
    private bool ShowConversation()
    {
        if (!LeavePage()) return false;
        (pageArea.Child as IDisposable)?.Dispose(); pageArea.Child = null; pageArea.IsVisible = false; conversationArea.IsVisible = true; UpdateCorner();
        return true;
    }
    // The settings page ends when another page or a conversation opens; a save still running keeps it open.
    private bool LeavePage()
    {
        if (settingsPage is not { } open) return true;
        if (!open.CanNavigateAway) { model.ReportActionError(LinuxStrings.MainWindow_LeavePage_1); return false; }
        settingsPage = null; open.ClosePage(); return true;
    }

    // ---- settings ----
    internal SettingsWindow? SettingsPageWindow => settingsPage;
    public void ShowSettings(SettingsPage page = SettingsPage.Profile)
    {
        if (!model.Connected || !LeavePage()) return;
        INotificationSwitch toggle = (INotificationSwitch?)notifications ?? new StoredNotificationSwitch(settingsStore);
        var editor = new SettingsWindow(model, OpenConnectionSettings, toggle, async () => { var end = HomeSessionEnd.Begin(model, tokens); ShowConversation(); if (await end.EndAsync()) { access?.SignOut(); model.SignOut(); } });
        model.ReturnToProfile();
        settingsPage = editor; pageArea.Child = editor.AsPage(() => ShowConversation()); pageArea.IsVisible = true; conversationArea.IsVisible = false; UpdateCorner();
        PageReady = editor.InitializeAsync(page);
    }

    // ---- startup: the Mac RootView phases ----
    public StartupPhase Startup => startup;
    public Control? StartupContent => startupHost.Child;
    private void ShowStartup(StartupPhase phase, string? message = null, SetupState? setup = null)
    {
        startupScreen.Send(phase.ToString());
        if (phase != StartupPhase.Failure) CancelStartupRetry();
        (startupHost.Child as IDisposable)?.Dispose();
        if (phase != StartupPhase.Ready) CloseSheet();
        startupHost.Child = phase switch
        {
            StartupPhase.Ready => null,
            StartupPhase.Checking => new StartupOpeningView(),
            StartupPhase.Failure => new StartupFailureView(message, () => _ = ConnectAsync(lastAddress ?? model.Server), OpenConnectionSettings),
            StartupPhase.Setup => new ServerSetupView(ConnectToAddress, ShowServerGuide, model.Server),
            StartupPhase.SignIn => SignInView(),
            StartupPhase.Paywall => new PaywallView(() => _ = ConnectAsync(model.Server), OpenConnectionSettings),
            _ => new OnboardingView(new SetupApi(model.Management.Api), setup!, CompleteOnboardingAsync, OpenConnectionSettings, model.ConnectionToken, key => model.Planning.SaveFeatureAsync("openCodeCredit", true, new() { ["apiKey"] = key }, model.ConnectionToken))
        };
        startupHost.IsVisible = phase != StartupPhase.Ready;
    }
    public void ShowServerSetup() => ShowStartup(StartupPhase.Setup);
    public void ShowServerGuide() { CloseSheet(); OpenSheet(LinuxStrings.MainWindow_ShowServerGuide_1, new ServerGuideView()); }
    // Settings needs a live connection, so an unreachable saved server is changed from the connection strip.
    public void OpenConnectionSettings()
    {
        if (settingsPage is { CanNavigateAway: false }) { model.ReportActionError(LinuxStrings.MainWindow_OpenConnectionSettings_1); return; }
        ShowConversation(); ShowServerSetup();
    }
    // a485: a server that enforces app sessions is answered by its own login (the code screen); a server without them keeps today's view. A refused stored token is gone for good.
    private Control SignInView()
    {
        if (!model.SessionLoginRequired) return new LoginView(OpenConnectionSettings, SignInAccessAsync);
        var origin = ServerOrigin.Parse(model.Server); tokens.Clear(origin);
        return new ConnectView(new BellApi(origin), origin, tokens, () => _ = ConnectAsync(model.Server), OpenConnectionSettings);
    }
    // F11: Cloudflare Access sign-in in the system browser; a failure comes back as the sentence for the login screen, success connects again.
    private async Task<string?> SignInAccessAsync()
    {
        if (access is null) return LinuxStrings.AccessLogin_Failed;
        try { await access.LoginAsync(ServerOrigin.Parse(model.Server), url => { ExternalLink.Launch(url); return Task.CompletedTask; }, CancellationToken.None); }
        catch (Exception error) { return error.Message; }
        _ = ConnectAsync(model.Server); return null;
    }
    private void RouteToLogin()
    {
        if (!model.NeedsLogin || connecting || startup == StartupPhase.SignIn) return;
        ShowStartup(StartupPhase.SignIn);
    }

    // Mac changeServer: the server entry screen replaces the window. The saved address stays until a new one is entered, so it is offered again.
    private async Task ChangeServerAsync(string address)
    {
        if (address == model.Server) { await ConnectAsync(address); return; }
        connecting = true;
        model.SignOut();
        await ConnectAsync(address);
    }
    // The Setup screen's 続ける: a bad address throws back to the field; the connection itself reports through the phases.
    private void ConnectToAddress(string text)
    {
        var origin = ServerOrigin.Parse(text);
        settingsStore.Save(settingsStore.Load() with { ServerUrl = origin.AbsoluteUri });
        _ = ChangeServerAsync(origin.AbsoluteUri);
    }
    // Mac bootstrap: opening, then the phase the server's answer decides. A failure retries by itself with the backoff (see ScheduleStartupRetry);
    // 「もう一度試す」 and 再接続 call this again at once. An automatic try keeps the failure page on screen instead of flashing the opening view.
    public async Task ConnectAsync(string address, bool automatic = false)
    {
        CancelStartupRetry();
        var generation = ++connectGeneration; connecting = true;
        if (address != lastAddress) startupAttempt = 0;
        lastAddress = address;
        if (!(automatic && startup == StartupPhase.Failure)) ShowStartup(StartupPhase.Checking);
        try
        {
            ServerOrigin.Parse(address);
            await model.ConnectAsync(address);
            await EnterAsync(generation);
        }
        catch (ArgumentException error) { if (generation == connectGeneration) ShowStartup(StartupPhase.Failure, error.Message); }
        finally { if (generation == connectGeneration) connecting = false; }
    }
    private async Task EnterAsync(int generation, SetupState? known = null)
    {
        var setup = known; var failure = model.ConnectionError;
        if (setup is null && model.Connected && !model.NeedsLogin)
            try { setup = await new SetupApi(model.Management.Api).StatusAsync(model.ConnectionToken); }
            catch (OperationCanceledException) when (model.ConnectionToken.IsCancellationRequested) { return; }
            catch (Exception error) { failure = error.Message; }
        // a485 7e: the paywall is the server's entitlement answer, read once per entry (a failed read shows the app).
        var paywalled = setup is not null && await new SubscriptionApi(model.Management.Api).PaywalledAsync(model.ConnectionToken);
        if (generation != connectGeneration) return;
        var route = StartupRoute.AfterConnect(model.NeedsLogin, model.Connected, setup, paywalled);
        if (route != StartupPhase.Failure) startupAttempt = 0;
        switch (route)
        {
            case StartupPhase.Ready: ShowStartup(StartupPhase.Ready); _ = SyncRoleAsync(); await FinishEntryAsync(setup!); break;
            case StartupPhase.Onboarding: ShowStartup(StartupPhase.Onboarding, setup: setup); break;
            case StartupPhase.SignIn: ShowStartup(StartupPhase.SignIn); break;
            case StartupPhase.Paywall: ShowStartup(StartupPhase.Paywall); break;
            default: ShowStartup(StartupPhase.Failure, failure); if (model.ConnectionRetryable) ScheduleStartupRetry(generation); break;
        }
    }
    private void CancelStartupRetry() { startupRetry?.Cancel(); startupRetry?.Dispose(); startupRetry = null; }
    // The failure page leaves by itself: wait the next backoff step, then connect again unless the page or the connection moved on meanwhile.
    private void ScheduleStartupRetry(int generation)
    {
        if (!AutoRetry) return;
        CancelStartupRetry();
        var source = startupRetry = new CancellationTokenSource(); var attempt = startupAttempt++;
        _ = RetryAsync();
        async Task RetryAsync()
        {
            try { await model.RetryDelayAsync(attempt, source.Token); }
            catch (OperationCanceledException) { return; }
            if (source.IsCancellationRequested || generation != connectGeneration || startup != StartupPhase.Failure) return;
            await ConnectAsync(lastAddress ?? model.Server, automatic: true);
        }
    }
    // After the server reports the first setup done: reload the lists (the guide member exists now) and enter the conversations.
    private async Task CompleteOnboardingAsync(SetupState ready)
    {
        var generation = ++connectGeneration; connecting = true;
        try { await model.ReconnectAsync(); await EnterAsync(generation, ready); }
        finally { if (generation == connectGeneration) connecting = false; }
    }
    // Contract 1.75 11.12: the kept add and the revocation check go out on the authenticated connection. A rejected add is dropped and said on the first screen; other failures keep the add for the next connection.
    private async Task SyncRoleAsync() { try { await LinuxAccountStore.SyncAsync(model.Management.Api.Origin, CancellationToken.None); } catch (Exception) { } }
    private async Task FinishEntryAsync(SetupState setup)
    {
        try
        {
            if (!setup.Complete && setup.GuideBotId is { } guide && model.Entries.FirstOrDefault(entry => entry.Target == new ChatTarget(guide, false)) is { } conversation) await model.SelectAsync(conversation);
            if (notifications is not null) await notifications.InitializeAsync();
            if (notifications is not null) await RefreshUpdateNoticeAsync();
        }
        catch (OperationCanceledException) when (model.ConnectionToken.IsCancellationRequested) { }
        catch (Exception error) { model.ReportActionError(error.Message); }
    }
    // A notification click: the update centre, or the conversation it came from. Only for the server this window is connected to.
    public async Task OpenNotificationAsync(string server, ChatTarget? target)
    {
        if (server != model.Server || !model.Connected) { model.ReportActionError(target is null ? LinuxStrings.MainWindow_OpenNotificationAsync_1 : LinuxStrings.MainWindow_OpenNotificationAsync_2); return; }
        Raise();
        if (target is null) { ShowUpdates(); return; }
        var entry = model.Conversations.FirstOrDefault(item => item.Target == target);
        if (entry is null) { model.ReportActionError(LinuxStrings.MainWindow_OpenNotificationAsync_3); return; }
        ShowConversation(); await model.SelectAsync(entry);
    }
    // A second launch raises this window.
    public void Raise()
    {
        if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal;
        Show(); Activate();
    }

    // ---- sheet and gallery ----
    public void OpenSheet(string title, Control content)
    {
        BeforeSheetOpens(content);
        sheetTitle.Text = title; AutomationProperties.SetName(sheetFrame, title);
        sheetHost.Content = content; sheet.IsVisible = true; sheet.Focus();
    }
    public void CloseSheet() { AfterSheetCloses(); sheetContent = null; sheetHost.Content = null; sheet.IsVisible = false; }
    // Mac PeerMessageSheet in the shared in-window sheet.
    // 転送 (forward.md): the sheet that opens from a message's 転送 button or menu.
    public DestinationSheet ShowForwardSheet(TimelineMessage message) { CloseSheet(); var view = DestinationSheet.Forward(model, message, CloseSheet); OpenSheet(LinuxStrings.ForwardViews_Forward_4, view); return view; }
    // 共有: what another app dragged into the conversation (Linux has no share sheet); the open conversation is the default destination.
    public DestinationSheet ShowShareSheet(ShareContent content, ImageAttachment[] images, int skipped) { CloseSheet(); var view = DestinationSheet.Share(model, content, images, skipped, CloseSheet); OpenSheet(LinuxStrings.ForwardViews_Share_6, view); return view; }
    public void ShowPeerSheet(TimelineMessage message) { CloseSheet(); OpenSheet(LinuxStrings.MainWindow_ShowPeerSheet_1, new PeerMessageView(model, message)); }
    // The sidebar Update badge (and an update notification) opens the Update sheet over the window, as on the Mac. It reads again every time it opens.
    private UpdateContent? sheetContent;
    private Task updateNotice = Task.CompletedTask;
    public Task SheetReady { get; private set; } = Task.CompletedTask;
    public Task UpdateNoticeReady => updateNotice;
    public bool UpdateBadgeVisible => updateBadge.IsVisible;
    public UpdateContent? UpdateSheet => sheetContent;
    public void ShowUpdates() => ShowUpdateSheet();
    public void ShowUpdateSheet()
    {
        if (!model.Connected) return;
        if (sheetContent is null) { CloseSheet(); OpenSheet(LinuxStrings.MainWindow_BuildUpdateBadge_2, sheetContent = new UpdateContent(model, settingsStore)); }
        SheetReady = sheetContent.RefreshAsync();
    }
    private Task RefreshUpdateNoticeAsync() => updateNotice = ReadUpdateNoticeAsync();
    private async Task ReadUpdateNoticeAsync()
    {
        var server = model.Server;
        try
        {
            var state = await new UpdateCenter(model.Management.Api, settingsStore).InventoryAsync(model.ConnectionToken);
            if (model.Server != server) return;
            if (notifications is not null) await notifications.NotifyUpdatesAsync(server, state.NotificationCandidates);
            // Mac UpdateBadge: shown only while some component has update_available; other states live on the Update page.
            updateBadge.IsVisible = state.Components.Any(item => item.Comparison.State == "update_available");
        }
        catch (OperationCanceledException) when (model.ConnectionToken.IsCancellationRequested) { }
        catch (Exception) { if (model.Server == server) updateBadge.IsVisible = false; }
    }
    // The image gallery covers the whole window (Mac fullScreenCover). Opening it again replaces the one that is open.
    public ImageGallery ShowGallery(string[] paths, int initial)
    {
        if (galleryHost.Children.Count == 0) focusBeforeGallery = FocusManager?.GetFocusedElement();
        galleryHost.Children.Clear();
        var gallery = new ImageGallery(model, paths, initial, CloseGallery); galleryHost.Children.Add(gallery); galleryHost.IsVisible = true; galleryHost.Focus();
        return gallery;
    }
    public ImageGallery? Gallery => galleryHost.Children.OfType<ImageGallery>().FirstOrDefault();
    public void CloseGallery()
    {
        galleryHost.Children.Clear(); galleryHost.IsVisible = false;
        var back = focusBeforeGallery; focusBeforeGallery = null; (back as Control)?.Focus();
    }

    private void WindowKeyDown(object? sender, KeyEventArgs e)
    {
        if (Gallery is { } gallery) { if (gallery.HandleKey(e.Key, e.KeyModifiers)) e.Handled = true; return; }
        if (cropSheet.IsVisible) { if (e.Key == Key.Escape) { CloseCropSheet(null); e.Handled = true; } return; }
        if (sheet.IsVisible) { if (e.Key == Key.Escape) { EscapeSheet(); e.Handled = true; } return; }
        if (startupHost.IsVisible) return;
        if (e.Key == Key.I && e.KeyModifiers == (KeyModifiers.Control | KeyModifiers.Shift)) { ToggleInspector(); e.Handled = true; return; }
        if (e.KeyModifiers == KeyModifiers.Control)
        {
            switch (e.Key)
            {
                case Key.D1: ShowConversation(); e.Handled = true; break;   // F21: the way back to the conversation
                case Key.D2: ShowSchedules(); e.Handled = true; break;
                case Key.D3: ShowGoals(); e.Handled = true; break;
                case Key.D4: ShowWorkGraph(); e.Handled = true; break;
                case Key.D5: ShowLattice(); e.Handled = true; break;
                case Key.OemComma: ShowSettings(); e.Handled = true; break;
                case Key.K: search.Focus(); search.SelectAll(); e.Handled = true; break;
            }
        }
    }

    // ---- window placement ----
    private void RestorePlacement()
    {
        var saved = settingsStore.Load(); DisplayPreference.Current = saved.ConversationOpening;
        if (saved.Window is not { } placement) return;
        Width = Math.Max(MinWidth, placement.Width); Height = Math.Max(MinHeight, placement.Height);
        var point = new PixelPoint((int)placement.Left, (int)placement.Top);
        if (Screens.All.Any(screen => screen.WorkingArea.Contains(point))) { Position = point; WindowStartupLocation = WindowStartupLocation.Manual; }
        if (placement.Maximized) WindowState = WindowState.Maximized;
        Closing += (_, _) =>
        {
            try { settingsStore.Save(settingsStore.Load() with { Window = new(Position.X, Position.Y, Width, Height, WindowState == WindowState.Maximized) }); }
            catch (Exception error) { Console.Error.WriteLine(LinuxStrings.MainWindow_RestorePlacement_1(error.Message)); }
        };
    }

}
