using Avalonia;
using Avalonia.VisualTree;
using Avalonia.Controls;
using Avalonia.Controls.Templates;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using BellTeam.Core;
using BellTeam.Linux;
using Window = BellTeam.Linux.Window;

namespace BellTeam.Android;

// The phone shape of the Linux MainWindow (docs/android-architecture.md): one page at a time — the conversation list, then a conversation —
// over the same Workspace, startup views, rows and message cards. Sheets, settings and the separate windows arrive as pages in later steps.
public sealed class PhoneShell : UserControl, IMessageHost, IInspectorHost
{
    private readonly AccessSession access = new();
    private readonly ISessionTokenStore tokens = new KeystoreSessionTokenStore();
    private readonly LinuxWorkspace model;
    private readonly SettingsStore settings = new(SettingsStore.UserDirectory);
    private readonly Border startupHost = new() { IsVisible = false };
    private readonly Grid deletedLayer = new() { Background = new SolidColorBrush(Color.Parse("#66000000")), IsVisible = false };
    // Sheets (forward, peer message) and the image gallery cover the page, like the Linux window's sheet and gallery.
    private readonly Grid sheetLayer = new() { Background = BellTheme.Canvas, IsVisible = false, RowDefinitions = new RowDefinitions("52,*") };
    private readonly TextBlock sheetTitle = new() { FontSize = 17, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Ink, VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center };
    private readonly ContentControl sheetBody = new();
    private readonly Button sheetSave = new() { Classes = { "plain" }, Background = BellTheme.ProminentFill, Foreground = Brushes.White, HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(0, 0, 12, 0), Padding = new Thickness(16, 6), IsVisible = false };
    private ISheetSave? sheetSaving;
    // The "windows" of the linked Linux screens (approvals, chart, graph) are pages of this stack: Window.Show pushes one, Window.Close pops it.
    private readonly Grid pageLayer = new() { Background = BellTheme.Canvas, IsVisible = false, RowDefinitions = new RowDefinitions("Auto,*") };
    private Grid pageHeader = null!;
    private void ShowPageHeader() => pageHeader.IsVisible = pages.Count == 0 || pages[^1].Content is not WorkspacePanelPage { HeaderHidden: true };
    private readonly TextBlock pageTitle = new() { FontSize = 17, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Ink, VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center };
    private readonly ContentControl pageBody = new();
    private readonly List<Window> pages = [];
    private readonly ApprovalsHub approvals;
    private readonly LinuxApprovalBoxDevice? approvalBox;
    private readonly Button approvalsEntry = new() { Classes = { "plain" }, Background = Brushes.White, Foreground = BellTheme.Ink, Padding = new Thickness(14, 8) };
    private readonly Grid galleryLayer = new() { Background = Brushes.Black, IsVisible = false };
    private readonly TextBlock quoteName = new() { FontSize = 13, FontWeight = FontWeight.Bold, Foreground = BellTheme.Violet, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly TextBlock quoteText = new() { FontSize = 14, Foreground = BellTheme.Muted, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly Border quoteBar = new() { Background = new SolidColorBrush(Color.FromArgb(166, 0xE8, 0xE0, 0xFF)), CornerRadius = new CornerRadius(16), Padding = new Thickness(14, 6, 6, 6), Margin = new Thickness(0, 0, 0, 8), IsVisible = false };
    private readonly Border root = new() { Background = BellTheme.Canvas };
    private readonly StackPanel list = new();
    private readonly Dictionary<ChatTarget, ConversationRow> rows = [];
    private readonly TextBox search = new() { Classes = { "bare" }, FontSize = 16, PlaceholderText = AndroidStrings.PhoneShell_search_1, MinHeight = 44, VerticalContentAlignment = VerticalAlignment.Center };
    private readonly TextBlock title = new() { FontSize = 17, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Ink, VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly TextBlock status = new() { FontSize = 13, Foreground = BellTheme.Red, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center };
    // The Mac window-wide band: one strip under whichever page is showing (list, conversation, settings).
    private readonly Border statusStrip = new() { Background = BellTheme.BandFill, Padding = new Thickness(12, 6), IsVisible = false };
    private readonly Grid listPage = new() { RowDefinitions = new RowDefinitions("Auto,*"), Background = BellTheme.SidebarFill };
    private readonly Grid conversationPage = new() { RowDefinitions = new RowDefinitions("Auto,*,Auto"), Background = BellTheme.ConversationBackground, IsVisible = false };
    private readonly Grid settingsPage = new() { RowDefinitions = new RowDefinitions("52,*"), Background = BellTheme.ConversationBackground, IsVisible = false };
    private PhoneSettingsPage? settingsBody;
    private CancellationTokenSource? settingsLife;
    private readonly ScrollViewer messageScroll = new() { VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto };
    private readonly NewestColumn messageColumn = new();
    private readonly MessageWindow shown; // the rows the list draws
    private bool unreadNew; // a row arrived while the reader was away from the newest
    // The same button as the Linux window (a471-latest-button-android): 最新へ when away from the newest, 新着メッセージ when a row arrived below; a tap returns to the newest and follows again.
    private readonly SeatApprovalBar seatApprovalBar = new();
    private readonly SeatLaunchBar seatLaunchBar = new(loginOnly: true);
        private readonly Button latest = new() { Classes = { "plain" }, Content = Icons.Draw(Icons.ArrowDown, 20, Brushes.White, thickness: 2.2), Width = 40, Height = 40, Padding = default, CornerRadius = new CornerRadius(20), HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(0, 0, 12, 12), Background = BellTheme.ProminentFill, Foreground = Brushes.White, IsVisible = false };
    private StackPanel? messageStack;
    private readonly ReplyTargetButton replyTarget;
    private readonly TextBox composer = new() { Classes = { "bare" }, AcceptsReturn = true, TextWrapping = TextWrapping.Wrap, MinHeight = 24, MaxHeight = 124, FontSize = 16, PlaceholderText = AndroidStrings.PhoneShell_composer_1 };
    private readonly SeatControlBar seatControlBar = new();
    private readonly GoalPill goalPill = new();
    private readonly WorkingLine workingLine = new();
    private readonly Button send = new() { Classes = { "plain" }, Content = AndroidStrings.PhoneShell_send_1, Background = BellTheme.Violet, Foreground = Brushes.White, Padding = new Thickness(18, 10) };
    private readonly Button stopCurrent = new() { Classes = { "plain" }, Background = BellTheme.Red, Width = 44, Height = 44, CornerRadius = new CornerRadius(22), Padding = default, VerticalAlignment = VerticalAlignment.Bottom, HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 8, 0), IsVisible = false,
        Content = new Border { Width = 13, Height = 13, CornerRadius = new CornerRadius(2.5), Background = Brushes.White } };
    private readonly TextBlock stopNotice = new() { FontSize = 14, TextWrapping = TextWrapping.Wrap, IsVisible = false };
    private readonly TextBlock sendError = new() { Foreground = BellTheme.Red, FontSize = 14, TextWrapping = TextWrapping.Wrap, IsVisible = false };
    private readonly Button edit;
    private readonly Button attach = new() { Classes = { "plain" }, Content = Icons.Draw(Icons.Paperclip, 22, BellTheme.Violet), Background = Brushes.Transparent, Width = 44, Height = 44, Padding = default, VerticalAlignment = VerticalAlignment.Bottom };
    private readonly StackPanel attachments = new() { Orientation = Orientation.Horizontal };
    private readonly ScrollViewer attachmentScroll = new() { VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled, HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto, IsVisible = false };
    private string attachmentKey = "";
    private StartupPhase phase = StartupPhase.Ready;
    private int generation, attempt;
    // A language chosen in Settings builds a new shell (every text is built once); the new one comes back to the settings page, and the old one lets go of the app-wide hooks and its connection.
    private bool retired, reopenSettings;
    public void Retire()
    {
        retired = true; generation++; retry?.Cancel(); EndSettings();
        (startupHost.Child as IDisposable)?.Dispose(); shown.Detach(); AccountStore.Foreground -= RefreshEntitlement; approvals.Dispose(); _ = approvalBox?.DisposeAsync(); model.Dispose();
    }
    private CancellationTokenSource? retry;
    private bool syncingComposer, listQueued;
    // Tablet two-pane (docs/architecture/modules/android): the same controls, placed by margin and width; none moves to another parent.
    private bool wide;
    // phone-detail.machine.json: which page is over the list.
    private readonly StateMachineRunner detail;
    private readonly Border welcome = new() { Background = BellTheme.ConversationBackground, IsVisible = false };
    private Button back = null!, settingsBack = null!;

    public PhoneShell(bool reopenSettings = false)
    {
        this.reopenSettings = reopenSettings;
        detail = new(LinuxMachines.Load("phone-detail"), new() { Guards = new Dictionary<string, Func<System.Text.Json.Nodes.JsonObject, System.Text.Json.JsonElement?, bool>> { ["oneColumn"] = (_, _) => !wide } });
        model = new LinuxWorkspace(origin => new BellApi(origin, new LiveEvents(new HttpClientHandler { AllowAutoRedirect = false, CookieContainer = access.Cookies })) { SessionToken = tokens.Load(origin) }, access.PrepareAsync);
        model.Paid = AccountStore.Paid; AccountStore.Foreground += RefreshEntitlement;
        AccountStore.Revoked = () => Dispatcher.UIThread.Post(() => _ = BeginAfterAccountAsync(forceGate: true));
        replyTarget = new ReplyTargetButton(model);
        // The Approval Box client of this phone (client-v0.5.md): /v1 now, the device session when the server says peer_channel; the server decides, no switch file.
        approvalBox = AndroidApprovalBoxDevice.Create(() => [.. model.Bots.Select(bot => (bot.Id, bot.DisplayName))]);
        approvals = new ApprovalsHub(model, approvalBox?.Source); approvalBox?.Attach(approvals); approvals.Changed += UpdateApprovalsEntry;
        PushRegistration.Workspace = () => model; AccountDeletion.Run = DeleteAccountAsync; PushRouter.Changed += () => Dispatcher.UIThread.Post(() => { if (!retired) RoutePush(); }); JoinLink.Changed += () => Dispatcher.UIThread.Post(() => { if (!retired) RouteJoin(); }); ShareIntake.Changed += () => Dispatcher.UIThread.Post(() => { if (!retired) RouteShare(); });
        Window.Pusher = PushPage; Window.Popper = PopPage;
        MarkdownView.LinkFailed = message => model.ReportActionError(message);
        MarkdownView.OpenPath = path => _ = WorkspacePanel.OpenAsync(model, path);
        WorkspacePanel.AutoOpenBrowser(model);
        WorkspacePanel.HostsClose = true;
        WorkspacePanel.Show = address => { var key = WorkspacePanel.ShownFor; var page = new WorkspacePanelPage(address); var panel = new Window { Title = LinuxStrings.Workspace_Title, Content = page }; panel.Closed += (_, _) => WorkspacePanel.Closed(key, !switchingConversation); page.CloseRequested += panel.Close; page.HeaderChanged += ShowPageHeader; panel.Show(); };
        // Links in messages and guides open in the system browser (there is no shell to execute an address on Android).
        // "Remove animations" (and animator duration scale off) turns the animators off.
        SystemMotion.Reduced = () => !global::Android.Animation.ValueAnimator.AreAnimatorsEnabled();
        ExternalLink.Opener = uri => MainActivity.Current.StartActivity(new global::Android.Content.Intent(global::Android.Content.Intent.ActionView, global::Android.Net.Uri.Parse(uri.AbsoluteUri)));
        back = new Button { Classes = { "plain" }, Content = Icons.Draw(Icons.ChevronRight, 22, BellTheme.Ink), Background = Brushes.Transparent, RenderTransform = new ScaleTransform(-1, 1), Width = 52, Height = 52 };
        Avalonia.Automation.AutomationProperties.SetName(back, AndroidStrings.PhoneShell_A11y_Back);
        back.Click += (_, _) => ShowList();
        // A member's conversation has its edit form (profile, AI, schedules) as a page of the linked Linux screen.
        edit = new Button { Classes = { "plain" }, Content = Icons.Draw(Icons.Gear, 22, BellTheme.Ink), Background = Brushes.Transparent, Width = 52, Height = 52, IsVisible = false };
        Avalonia.Automation.AutomationProperties.SetName(edit, AndroidStrings.PhoneShell_A11y_MemberEdit);
        edit.Click += (_, _) => { if (model.Selected is { Target.IsRoom: true } room) ShowRoomSheet(room.Target.Id); else ShowMemberEditor(); };
        screenButton = new Button { Classes = { "plain" }, Content = Icons.Draw(InspectorIcons.Info, 22, BellTheme.Ink), Background = Brushes.Transparent, Width = 52, Height = 52, IsVisible = false };
        Avalonia.Automation.AutomationProperties.SetName(screenButton, AndroidStrings.PhoneShell_Profile);
        screenButton.Click += (_, _) => ShowProfile();
        exportButton = new Button { Classes = { "plain" }, Content = Icons.Draw(Icons.Download, 22, BellTheme.Ink), Background = Brushes.Transparent, Width = 52, Height = 52, IsVisible = false };
        Avalonia.Automation.AutomationProperties.SetName(exportButton, AndroidStrings.PhoneShell_Export);
        exportButton.Click += async (_, _) => await ExportAsync();
        workspaceButton = new Button { Classes = { "plain" }, Content = Icons.Draw(Icons.Window, 22, BellTheme.Ink), Background = Brushes.Transparent, Width = 52, Height = 52, IsVisible = false };
        Avalonia.Automation.AutomationProperties.SetName(workspaceButton, LinuxStrings.Workspace_Title);
        workspaceButton.Click += async (_, _) => await WorkspacePanel.OpenAsync(model, null);
        var header = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto,Auto,Auto,Auto"), Background = BellTheme.BandFill, Children = { back, title, screenButton, workspaceButton, exportButton, edit } };
        Grid.SetColumn(title, 1); Grid.SetColumn(screenButton, 2); Grid.SetColumn(workspaceButton, 3); Grid.SetColumn(exportButton, 4); Grid.SetColumn(edit, 5);
        Grid.SetRow(header, 0);
        var settingsButton = new Button { Classes = { "plain" }, Content = Icons.Draw(Icons.Gear, 22, BellTheme.Ink), Background = Brushes.Transparent, Width = 48, Height = 48 };
        Avalonia.Automation.AutomationProperties.SetName(settingsButton, AndroidStrings.PhoneShell_A11y_Settings);
        settingsButton.Click += (_, _) => ShowSettings();
        var searchBar = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), Margin = new Thickness(12, 8), Children = { new Border { Background = Brushes.White, CornerRadius = new CornerRadius(12), Padding = new Thickness(12, 0), Child = search }, settingsButton } };
        Grid.SetColumn(settingsButton, 1);
        approvalsEntry.Click += (_, _) => { if (!wide || ClearPages()) ShowApprovals(); };
        var chart = SettingsUi.Capsule(AndroidStrings.PhoneShell_PhoneShell_1, Brushes.White, BellTheme.Ink, 12, 14, new Thickness(14, 8)); chart.Click += (_, _) => { if (!wide || ClearPages()) ShowLattice(); };
        var graph = SettingsUi.Capsule(AndroidStrings.PhoneShell_PhoneShell_2, Brushes.White, BellTheme.Ink, 12, 14, new Thickness(14, 8)); graph.Click += (_, _) => { if (!wide || ClearPages()) ShowWorkGraph(); };
        chart.Margin = graph.Margin = approvalsEntry.Margin = new Thickness(0, 0, 8, 8);
        var schedules = SettingsUi.Capsule(AndroidStrings.PhoneShell_Entry_Schedules, Brushes.White, BellTheme.Ink, 12, 14, new Thickness(14, 8)); schedules.Click += (_, _) => { if (!wide || ClearPages()) ShowSchedules(); };
        var goals = SettingsUi.Capsule(AndroidStrings.PhoneShell_Entry_Goals, Brushes.White, BellTheme.Ink, 12, 14, new Thickness(14, 8)); goals.Click += (_, _) => { if (!wide || ClearPages()) ShowGoals(); };
        var newMember = SettingsUi.Capsule(AndroidStrings.PhoneShell_Entry_NewMember, Brushes.White, BellTeam.Linux.BellTheme.Ink, 12, 14, new Thickness(14, 8)); newMember.Click += (_, _) => ShowMemberSheet();
        var newRoom = SettingsUi.Capsule(AndroidStrings.PhoneShell_Entry_NewRoom, Brushes.White, BellTeam.Linux.BellTheme.Ink, 12, 14, new Thickness(14, 8)); newRoom.Click += (_, _) => ShowRoomSheet(null);
        schedules.Margin = goals.Margin = newMember.Margin = newRoom.Margin = new Thickness(0, 0, 8, 8);
        var entries = new WrapPanel { Margin = new Thickness(12, 0, 12, 0), Children = { approvalsEntry, schedules, goals, chart, graph, newMember, newRoom } };   // F21: wraps at large text sizes instead of clipping
        var barAndEntries = new StackPanel { Children = { searchBar, entries } };
        listPage.Children.Add(barAndEntries);
        var scroll = new ScrollViewer { Content = list }; Grid.SetRow(scroll, 1); listPage.Children.Add(scroll);
        search.TextChanged += (_, _) => model.Search = search.Text ?? "";

        shown = new MessageWindow(model.Messages); messageColumn.Rows = shown;
        // A trim on the way back waits for the layout pass that reported it.
        messageColumn.FollowingChanged += () => { if (!messageColumn.Following) shown.SetFollowing(false); else Dispatcher.UIThread.Post(() => shown.SetFollowing(messageColumn.Following)); };
        shown.CollectionChanged += (_, _) => messageColumn.LayoutChanging();
        var messages = new ItemsControl { ItemsSource = shown, ItemTemplate = new FuncDataTemplate<MessageItem>((item, _) => new MessageCard(item, model, Select)) };
        messageScroll.ScrollChanged += (_, args) => { ShowLatestButton(); NoteScrollUp(args); messageColumn.FillBelow(messageScroll); FillScreen(); };
        messageScroll.PropertyChanged += (_, args) => { if (args.Property == ScrollViewer.ViewportProperty) { messageColumn.MinHeight = messageScroll.Viewport.Height; FillScreen(); } };
        messageStack = new StackPanel { VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(8, 12), Children = { messages } };
        messageStack.PropertyChanged += (_, args) => { if (args.Property == BoundsProperty) FillScreen(); };
        messageColumn.Children.Add(messageStack); messageScroll.Content = messageColumn;
        Grid.SetRow(messageScroll, 1); Grid.SetRow(latest, 1);
        latest.Click += (_, _) => { unreadNew = false; shown.ShowNewest(); messageColumn.FollowNewest(); latest.IsVisible = false; };
        composer.TextChanged += (_, _) => { if (syncingComposer) return; syncingComposer = true; try { model.DraftText = composer.Text ?? ""; } finally { syncingComposer = false; } };
        send.Click += async (_, _) => { await model.SendAsync(); if (model.DraftText.Length == 0 && model.SendError is null && TopLevel.GetTopLevel(this)?.FocusManager?.GetFocusedElement() is not TextBox) DismissKeyboard(); };   // the send is asynchronous: a field the user moved on to keeps its focus
        // The single-line search field's Done key ends the entry; the multiline composer keeps Enter as a new line.
        search.KeyDown += (_, e) => { if (e.Key == Key.Enter) { e.Handled = true; DismissKeyboard(); } };
        Avalonia.Automation.AutomationProperties.SetName(stopCurrent, LinuxStrings.MainWindow_MainWindow_4);
        ToolTip.SetTip(stopCurrent, LinuxStrings.MainWindow_MainWindow_4);
        stopCurrent.Click += (_, _) => _ = model.StopCurrentAsync();
        attachmentScroll.Content = attachments;
        Avalonia.Automation.AutomationProperties.SetName(attach, AndroidStrings.PhoneShell_A11y_Attach);
        attach.Click += async (_, _) => await AttachAsync();
        var input = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto,Auto"), Children = { attach, composer, stopCurrent, send } };
        Grid.SetColumn(composer, 1); composer.Margin = new Thickness(0, 4, 8, 4); Grid.SetColumn(stopCurrent, 2); Grid.SetColumn(send, 3); send.VerticalAlignment = VerticalAlignment.Bottom;
        var pill = new Border { Background = BellTheme.Canvas, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(24), Padding = new Thickness(14, 4, 6, 4), Child = input };
        var cancelQuote = new Button { Classes = { "plain" }, Width = 40, Height = 40, Padding = default, CornerRadius = new CornerRadius(20), Background = Brushes.Transparent, Content = Icons.Draw(Icons.Close, 16, BellTheme.Muted) };
        Avalonia.Automation.AutomationProperties.SetName(cancelQuote, AndroidStrings.PhoneShell_A11y_CancelQuote);
        cancelQuote.Click += (_, _) => model.CancelQuote(); Grid.SetColumn(cancelQuote, 1);
        quoteBar.Child = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), Children = { new StackPanel { VerticalAlignment = VerticalAlignment.Center, Children = { quoteName, quoteText } }, cancelQuote } };
        var band = new Border { Background = BellTheme.BandFill, Child = new StackPanel { Margin = new Thickness(12, 8), Children = { sendError, stopNotice, attachmentScroll, replyTarget, new SeatTargetLine(model), quoteBar, workingLine, pill, goalPill, seatControlBar } } };
        Grid.SetRow(band, 2);
        // seat-approval-clients: the Bot's tool approvals over the top of its messages (the same SeatApprovalBar as Linux).
        seatApprovalBar.Attach(model); seatLaunchBar.Attach(model, () => OwnerWindow.Of(this));
        var topNotices = new StackPanel { Children = { seatLaunchBar, seatApprovalBar }, VerticalAlignment = VerticalAlignment.Top }; Grid.SetRow(topNotices, 1);
        header.Height = 52; conversationPage.Children.Add(new StackPanel { Background = BellTheme.BandFill, Children = { header, new SeatTabBar(model) } }); conversationPage.Children.Add(messageScroll); conversationPage.Children.Add(latest); conversationPage.Children.Add(band); conversationPage.Children.Add(topNotices);

        settingsBack = new Button { Classes = { "plain" }, Content = Icons.Draw(Icons.ChevronRight, 22, BellTheme.Ink), Background = Brushes.Transparent, RenderTransform = new ScaleTransform(-1, 1), Width = 52, Height = 52 };
        Avalonia.Automation.AutomationProperties.SetName(settingsBack, AndroidStrings.PhoneShell_A11y_Back);
        settingsBack.Click += (_, _) => ShowList();
        var settingsHeader = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*"), Background = BellTheme.BandFill, Children = { settingsBack, new TextBlock { Text = AndroidStrings.PhoneShell_PhoneShell_4, FontSize = 17, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Ink, VerticalAlignment = VerticalAlignment.Center } } };
        Grid.SetColumn(settingsHeader.Children[1], 1); settingsPage.Children.Add(settingsHeader);
        var hello = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center, MaxWidth = 450, Margin = new Thickness(30), Spacing = 14 };
        foreach (var (words, size, weight, brush) in new[] { (LinuxStrings.MainWindow_BuildConversation_6, 29d, FontWeight.Bold, BellTheme.Ink), (LinuxStrings.MainWindow_BuildConversation_7, 16d, FontWeight.Normal, BellTheme.Muted) })
            hello.Children.Add(new TextBlock { Text = words, FontSize = size, FontWeight = weight, Foreground = brush, TextAlignment = TextAlignment.Center, TextWrapping = TextWrapping.Wrap });
        welcome.Child = hello; settingsBody = null;
        var pageHost = new Grid { Children = { listPage, conversationPage, settingsPage, welcome } };
        statusStrip.Child = status; Grid.SetRow(statusStrip, 1);
        var column = new Grid { RowDefinitions = new RowDefinitions("*,Auto"), Children = { pageHost, statusStrip } };
        var closeSheet = new Button { Classes = { "plain" }, Content = Icons.Draw(Icons.Close, 20, BellTheme.Ink), Background = Brushes.Transparent, Width = 52, Height = 52, HorizontalAlignment = HorizontalAlignment.Left };
        Avalonia.Automation.AutomationProperties.SetName(closeSheet, AndroidStrings.PhoneShell_A11y_Close);
        closeSheet.Click += (_, _) => CloseSheet();
        sheetSave.Click += (_, _) => { if (sheetSaving is { CanSave: true } save) _ = save.SaveAsync(); };
        sheetLayer.Children.Add(new Grid { Background = BellTheme.BandFill, Children = { sheetTitle, closeSheet, sheetSave } }); Grid.SetRow(sheetBody, 1); sheetLayer.Children.Add(sheetBody);
        var pageBack = new Button { Classes = { "plain" }, Content = Icons.Draw(Icons.ChevronRight, 22, BellTheme.Ink), Background = Brushes.Transparent, RenderTransform = new ScaleTransform(-1, 1), Width = 52, Height = 52 };
        Avalonia.Automation.AutomationProperties.SetName(pageBack, AndroidStrings.PhoneShell_A11y_Back);
        pageBack.Click += (_, _) => GoBackPage();
        pageHeader = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*"), Background = BellTheme.BandFill, Children = { pageBack, pageTitle } }; Grid.SetColumn(pageTitle, 1);
        pageLayer.Children.Add(pageHeader); Grid.SetRow(pageBody, 1); pageLayer.Children.Add(pageBody);
        root.Child = new Grid { Children = { column, pageLayer, startupHost, sheetLayer, galleryLayer, deletedLayer } };
        Content = root;
        SizeChanged += (_, _) => Place();
        foreach (var cover in new Control[] { sheetLayer, galleryLayer, startupHost, deletedLayer }) cover.PropertyChanged += (_, args) => { if (args.Property == IsVisibleProperty) Place(); };

        model.PropertyChanged += (_, args) => Dispatcher.UIThread.Post(() => ModelChanged(args.PropertyName));
        model.Entries.CollectionChanged += (_, _) => QueueListRebuild();
        // a471-open-newest-linux: the newest row is the anchor (NewestColumn, shared with the Linux window): opening or sending asks to be at the newest; a row that arrives there is at the newest in the same layout pass, one that arrives while the reader reads older rows leaves the view where it is.
        model.ScrollToBottom += force =>
        {
            if (force) { shown.ShowNewest(); messageColumn.FollowNewest(); }
            else if (!messageColumn.Following) { unreadNew = true; ShowLatestButton(); }
        };
        model.ScrollToMessage += (id, quote) => Dispatcher.UIThread.Post(() =>
        {
            if (model.Messages.FirstOrDefault(item => item.Message.Id == id) is not { } item) return;
            messageColumn.Reveal(messageScroll, item, quote); ShowLatestButton();
        }, DispatcherPriority.Background);
        model.ThisPc = new NoThisPc();
        // A field that gets focus scrolls into view once the keyboard has taken its space.
        AddHandler(GotFocusEvent, (_, e) => { if (e.Source is TextBox box) { Dispatcher.UIThread.Post(() => Reveal(box), DispatcherPriority.Background); DispatcherTimer.RunOnce(() => Reveal(box), TimeSpan.FromMilliseconds(350)); } });
        AttachedToVisualTree += (_, _) => Attached();
        DetachedFromVisualTree += (_, _) => { detach?.Invoke(); detach = null; };
        Loaded += (_, _) => _ = BeginAfterAccountAsync();
    }

    // Clearing focus closes the soft keyboard (Avalonia drops the IME client); a draft the send rejected keeps its focus and its text.
    private void DismissKeyboard() { Focusable = true; Focus(); }

    // The whole field plus some room under it, not only the caret line, so the field and the button below it are not left under the keyboard.
    private static void Reveal(Control? field) => field?.BringIntoView(new Rect(0, 0, field.Bounds.Width, field.Bounds.Height + 140));

    // The TopLevel and its panes outlive this shell (a language change builds a new one), so the handlers come off with it.
    private Action? detach;

    private void Attached()
    {
        if (TopLevel.GetTopLevel(this) is not { } top) return;
        // Android 15+ (edge-to-edge) leaves the window full height under the keyboard, so the page is lifted here; older versions already shrink it (AdjustResize), and lifting again doubles the gap.
        var pane = top.InputPane;
        EventHandler<Avalonia.Controls.Platform.InputPaneStateEventArgs> lift = (_, e) =>
        {
            if (retired) return;
            root.Margin = new Thickness(0, 0, 0, e.NewState == Avalonia.Controls.Platform.InputPaneState.Open && OperatingSystem.IsAndroidVersionAtLeast(35) ? e.EndRect.Height : 0);
            DispatcherTimer.RunOnce(() => Reveal(top.FocusManager?.GetFocusedElement() as Control), TimeSpan.FromMilliseconds(150));
        };
        // A keyboard that vanishes without an animation (its process dies) raises no StateChanged; the inset pass still raises this, just before the pane's State is updated, hence the post.
        EventHandler<Avalonia.Controls.Platform.SafeAreaChangedArgs> drop = (_, _) => Dispatcher.UIThread.Post(() =>
        {
            if (!retired && pane?.State == Avalonia.Controls.Platform.InputPaneState.Closed && root.Margin.Bottom != 0) root.Margin = default;
        });
        var insets = OperatingSystem.IsAndroidVersionAtLeast(35) ? top.InsetsManager : null;
        ComboBox? OpenList() => top.GetVisualDescendants().OfType<ComboBox>().FirstOrDefault(list => list.IsDropDownOpen);
        // Back closes an open list first: leaving the page under it would lose an unsaved edit. A Back key also arrives as
        // Escape: closed by that, the list is gone when BackRequested comes and the page is left. So the press never reaches
        // the list, and the release closes it only after BackRequested has had it (a keyboard's Escape sends no BackRequested).
        EventHandler<KeyEventArgs> escapeDown = (_, e) => { if (e.Key == Key.Escape && OpenList() is not null) e.Handled = true; };
        EventHandler<KeyEventArgs> escapeUp = (_, e) => { if (e.Key == Key.Escape) Dispatcher.UIThread.Post(() => { if (OpenList() is { } open) open.IsDropDownOpen = false; }); };
        // A back gesture begins as a press at the edge: it closes the list, as any touch outside it does, and Back follows the
        // swipe. That Back closed the list; it does not leave the page as well. The swipe ends in Cancel or in an Up far to the
        // side; a tap ends where it began.
        // shortcut: any sideways or cancelled press that closed a list counts, so a Back key right after one does nothing once;
        // compare with the system gesture insets if that is ever felt.
        var listPressed = false; var pressedAt = 0f;
        var slop = global::Android.Views.ViewConfiguration.Get(MainActivity.Current)!.ScaledTouchSlop;
        Action<global::Android.Views.MotionEvent> touched = touch =>
        {
            if (touch.ActionMasked == global::Android.Views.MotionEventActions.Down) { listPressed = OpenList() is not null; pressedAt = touch.GetX(); }
            else if (touch.ActionMasked == global::Android.Views.MotionEventActions.Up && Math.Abs(touch.GetX() - pressedAt) <= slop) listPressed = false;
        };
        MainActivity.Touched = touched;
        EventHandler<Avalonia.Interactivity.RoutedEventArgs> back = (_, e) =>
        {
            if (retired) return;
            var closedByPress = listPressed; listPressed = false;
            if (OpenList() is { } open) { open.IsDropDownOpen = false; e.Handled = true; }
            else if (closedByPress) e.Handled = true;
            else if (galleryLayer.IsVisible) { CloseGallery(); e.Handled = true; }
            else if (sheetLayer.IsVisible) { if (sheetSaving?.DismissPopup() != true) CloseSheet(); e.Handled = true; }
            else if (pages.Count != 0) { GoBackPage(); e.Handled = true; }
            else if (startupHost.IsVisible && startupHost.Child is AccountGate gate && gate.GoBack()) e.Handled = true;
            else { var from = Detail; detail.Send("BACK"); if (Detail != from) { ApplyDetail(); e.Handled = true; } }
        };
        if (pane is not null) pane.StateChanged += lift;
        if (insets is not null) insets.SafeAreaChanged += drop;
        top.BackRequested += back;
        top.AddHandler(KeyDownEvent, escapeDown, Avalonia.Interactivity.RoutingStrategies.Tunnel);
        top.AddHandler(KeyUpEvent, escapeUp, Avalonia.Interactivity.RoutingStrategies.Tunnel);
        detach = () =>
        {
            if (pane is not null) pane.StateChanged -= lift;
            if (insets is not null) insets.SafeAreaChanged -= drop;
            top.BackRequested -= back;
            if (MainActivity.Touched == touched) MainActivity.Touched = null;
            top.RemoveHandler(KeyDownEvent, escapeDown);
            top.RemoveHandler(KeyUpEvent, escapeUp);
        };
    }

    // First run order (app-sessions.md 7e): the account (this phone's own Play purchase, or the QR answered by a paying phone, contract 1.36 s10) comes before any server. A phone whose purchase or kept period holds goes
    // straight on; a build with no form (LocalFormIds: an open-source build, which carries no gate) goes on too, but a store that cannot be asked on an official build shows the gate (Marian intake).
    // Layer 1 stands before the server only on a first start that is not entitled, with the free way in; a saved server opens at once and AI use is gated at each use (Workspace.EnsureAiAsync, login-billing 1.76 D1.5).
    // forceGate is the parent's revocation.
    private async Task BeginAfterAccountAsync(bool forceGate = false)
    {
        var entitled = await EntitledAsync();
        if (entitled || !forceGate && !string.IsNullOrWhiteSpace(settings.Load().ServerUrl)) { Begin(); return; }
        ShowAccountGate(preServer: !forceGate);
    }

    // The kept period holds, or this phone's own Play purchase. No form = an open-source build, no gate (app-sessions.md 7e); a failed store read on an official build is not entitled.
    private static async Task<bool> EntitledAsync()
    {
        if (AccountStore.Local is not { } local) return true;
        try { AccountStore.OwnsPurchase = (await local.OwnPurchasesAsync()).Any(purchase => purchase.Products.Contains(LocalFormIds.ProductId)); }
        catch (Kitepon.LoginBilling.LoginBillingException) { AccountStore.OwnsPurchase = false; }
        return AccountStore.Paid();
    }

    private void RefreshEntitlement() => Dispatcher.UIThread.Post(() => { _ = EntitledAsync(); if (phase == StartupPhase.Ready && model.Connected) _ = SyncRoleAsync(); });

    private void ShowAccountGate(bool preServer)
    {
        (startupHost.Child as IDisposable)?.Dispose();
        startupHost.Child = new AccountGate(Begin, Begin, preServer); startupHost.IsVisible = true;
    }

    // 「アカウントを削除」 (a540; Rapi's final table, Poli approved; docs/architecture/modules/apple/account-deletion.md): BellTeam holds nothing on any server, so the deletion is a local sign-out plus Approval Box's sign-out.
    // ⓪ first, on the live connection: the push registration (a device whose token the server still holds would keep getting notifications after the screen said it was deleted; Tronie 2026-11-23). ① the two sign-outs, each tried;
    // one that passed stays passed; if either fails nothing else is touched and the failure alone is shown. ② only when both passed: the connection (tokens, Access login, window state, saved address) and the first screen under one result alert.
    // It never stops the other devices.
    private async Task DeleteAccountAsync()
    {
        var failed = new DeletionFailures();
        if (await PushRegistration.UnregisterAsync(model) is { } pushFailure) { failed.Add(AndroidStrings.PhoneShell_DeleteAccountAsync_1, pushFailure); ShowDeletionResult(AccountDeletionText.FailedTitle, failed.Text); return; }
        if (approvalBox is { } device) try { await device.DeleteLocalAsync(); } catch (Exception error) { failed.Add(AndroidStrings.PhoneShell_DeleteAccountAsync_2, error, (error as Kitepon.LoginBilling.LoginBillingException)?.Status ?? 0); }
        try { AccountStore.Local?.SignOutLocal(); } catch (Exception error) { failed.Add(AndroidStrings.PhoneShell_DeleteAccountAsync_3, error); }
        if (failed.Any) { ShowDeletionResult(AccountDeletionText.FailedTitle, failed.Text); return; }
        AccountStore.Entry.Send("FORGOTTEN");
        CloseAllPages();
        if (model.Server is { Length: > 0 } server && Uri.TryCreate(server, UriKind.Absolute, out _)) tokens.Clear(ServerOrigin.Parse(server));
        access.SignOut();
        model.SignOut();
        settings.Save(settings.Load() with { ServerUrl = null });
        ShowList();
        ShowDeletionResult(AccountDeletionText.ResultTitle, AccountCard.DoneText);
        await BeginAfterAccountAsync();
    }

    private void ShowDeletionResult(string title, string body)
    {
        deletedLayer.Children.Clear();
        deletedLayer.Children.Add(FormKit.AlertFrame(title, body, () => deletedLayer.IsVisible = false, new AlertChoice(AndroidStrings.PhoneShell_ShowDeletionResult_1, Bold: true)));
        deletedLayer.IsVisible = true;
    }

    private void Begin()
    {
        var saved = settings.Load().ServerUrl;
        if (StartupRoute.Initial(saved, signedIn: true) != StartupPhase.Checking) ShowStartup(StartupPhase.Setup); else _ = ConnectAsync(saved!);   // the account gate has run before Begin
    }

    // ---- the pages of the linked screens ----
    private void ShowMemberEditor()
    {
        if (model.Selected is not { IsMember: true } member) return;
        var window = new MemberEditorWindow(model, member.Target.Id, openChart: id => ShowLattice()?.OpenChart(id));
        window.Show(); _ = window.InitializeAsync();
    }
    private void ShowDetailedSettings() => _ = ShowDetailedSettingsAsync(null);
    private async Task ShowDetailedSettingsAsync(BellTeam.Linux.SettingsPage? open)
    {
        if (!model.Connected) return;
        var window = new SettingsWindow(model, () => { CloseAllPages(); ShowStartup(StartupPhase.Setup); }, new StoredNotificationSwitch(settings), async () => { var end = HomeSessionEnd.Begin(model, tokens); CloseAllPages(); await PushRegistration.UnregisterAsync(model); if (await end.EndAsync()) { access.SignOut(); ShowList(); model.SignOut(); } },
            // The app draws Billing and About itself on PhoneSettingsPage; Connection and Notifications stay reachable in compact mode so Android can configure server-side cloudflare and notifications (desktop-only rows inside them are hidden when Compact is true).
            [BellTeam.Linux.SettingsPage.Billing, BellTeam.Linux.SettingsPage.About]);
        window.Show(); await window.InitializeAsync();
        if (open is { } page) await window.SelectAsync(page);
    }

    private void PushPage(Window window)
    {
        if (pages.Contains(window)) return;
        // The screens were drawn for a desktop window: here they fill the page.
        window.Width = window.Height = double.NaN; window.MinWidth = window.MinHeight = 0; window.MaxWidth = window.MaxHeight = double.PositiveInfinity;
        pages.Add(window); ShowTopPage();
    }
    private void PopPage(Window window) { pages.Remove(window); ShowTopPage(); }
    private void ShowTopPage()
    {
        UpdateViewing();
        if (pages.Count == 0) { pageBody.Content = null; pageLayer.IsVisible = false; return; }
        var top = pages[^1]; pageTitle.Text = top.Title ?? ""; pageBody.Content = top; ShowPageHeader(); pageLayer.IsVisible = true; Place();
    }
    private void GoBackPage() { if (pages.Count == 0) return; var top = pages[^1]; if (top is IPageBack back && back.GoBack() || top.Content is IPageBack inside && inside.GoBack()) return; top.Close(); }
    private void CloseAllPages() { foreach (var window in pages.ToArray()) window.Close(); }
    // Opening another conversation closes the panel page without the user closing it: its open state stays, and returning to that conversation reopens it.
    private bool switchingConversation;
    // opened: runs once that conversation is selected and shown, before its history loads.
    private async Task OpenConversationAsync(ConversationEntry entry, Action? opened = null)
    {
        // The open conversation: the pages close as the person's own close (the panel stays closed); its messages and scroll position stay.
        if (model.Selected?.Target == entry.Target) { if (ClearPages()) { ShowConversation(); opened?.Invoke(); } return; }
        switchingConversation = true; var cleared = false; try { cleared = ClearPages(); } finally { switchingConversation = false; }
        if (!cleared) return;
        ShowConversation(); var loading = model.SelectAsync(entry); opened?.Invoke(); await loading; _ = WorkspacePanel.RestoreAsync(model);
    }

    private void ShowApprovals(string? decisionId = null)
    {
        if (!model.Connected) return;
        var window = ApprovalsWindow.Open(approvals, model, (project, card) => ShowLattice()?.OpenCard(project, card), (botId, decision) => _ = OpenChatAsync(botId, AndroidStrings.PhoneShell_ShowApprovals_1, decision));
        window.Compact = true; window.Show(); if (decisionId is not null) window.Select(decisionId);
    }
    private LatticeWindow? ShowLattice()
    {
        if (!model.Connected) return null;
        var window = LatticeWindow.Open(model, botId => OpenChatAsync(botId, AndroidStrings.PhoneShell_ShowLattice_1), id => ShowApprovals(id));
        LatticeWindow.Compact = true; window.Show(); return window;
    }
    private Button exportButton = null!, screenButton = null!, workspaceButton = null!;

    // F13: the schedules and the goals are pages of the same stack as the chart (the Linux pages, linked).
    private void ShowSchedules() { if (!model.Connected) return; var page = new SchedulesPage(model, this); new Window { Title = AndroidStrings.PhoneShell_Entry_Schedules, Content = page }.Show(); _ = page.InitializeAsync(); }
    private void ShowGoals() { if (!model.Connected) return; var page = new GoalsPage(model, this); new Window { Title = AndroidStrings.PhoneShell_Entry_Goals, Content = page }.Show(); _ = page.InitializeAsync(); }
    // F13: 会話を書き出す. The picker hands back a content address, not a path, so the export is written to a temporary file by the workspace and copied into what the person chose.
    private async Task ExportAsync()
    {
        if (model.Selected is not { } entry || TopLevel.GetTopLevel(this) is not { } top) return;
        var file = await top.StorageProvider.SaveFilePickerAsync(new Avalonia.Platform.Storage.FilePickerSaveOptions { SuggestedFileName = $"BellTeam-{entry.Target.Id}.json", FileTypeChoices = [new Avalonia.Platform.Storage.FilePickerFileType(LinuxStrings.MainWindow_ExportAsync_1) { Patterns = ["*.json"] }] });
        if (file is null) return;
        var temp = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "bellteam-export-" + Guid.NewGuid().ToString("N") + ".json");
        try
        {
            await model.ExportAsync(temp);   // a failure is reported by the workspace and leaves no file
            if (!System.IO.File.Exists(temp)) return;
            await using var target = await file.OpenWriteAsync(); await using var source = System.IO.File.OpenRead(temp); await source.CopyToAsync(target);
        }
        catch (Exception error) { model.ReportActionError(UserError.Text(error)); }
        finally { try { System.IO.File.Delete(temp); } catch (IOException) { } }
    }
    // F13: text shared to this app from another app opens the 共有 destination sheet (once connected; until then the text waits in ShareIntake).
    private void RouteShare()
    {
        if (!model.Connected || ShareIntake.Take() is not { } text || ShareDrop.Parse(text) is not { } content) return;
        CloseAllPages();
        var view = DestinationSheet.Share(model, content, [], 0, CloseSheet); OpenSheet(LinuxStrings.ForwardViews_Share_6, view);
    }
    // F13: adding a member or a room, and editing a room, are the Linux editor forms in the sheet (a member is edited in its own page, ShowMemberEditor).
    private void ShowMemberSheet()
    {
        if (!model.Connected) return;
        var view = new MemberEditorView(model, null, null); view.Closer = CloseSheet; OpenSheet(LinuxStrings.MainWindow_Inspector_ShowMemberSheet_1, view); _ = view.InitializeAsync();
    }
    private void ShowRoomSheet(string? id)
    {
        if (!model.Connected) return;
        var view = new RoomEditorView(model, id); view.Closer = CloseSheet; OpenSheet(id is null ? LinuxStrings.MainWindow_Inspector_ShowRoomSheet_1 : LinuxStrings.MainWindow_Inspector_ShowRoomSheet_2, view); _ = view.InitializeAsync();
    }
    // F13: the profile and its actions (AIと操作: restart, the chart buttons, the screen, edit) are the Linux ProfileView as a page; this shell is its host.
    private void ShowProfile()
    {
        if (!model.Connected || model.Selected is null) return;
        new Window { Title = AndroidStrings.PhoneShell_Profile, Content = new ScrollViewer { Content = new ProfileView(model) { Host = this, Margin = new Thickness(16, 12) } } }.Show();
    }
    // Botの画面を見る: the workspace opens the screen (ScreenVisible); here it is a page, and leaving the page returns the workspace to the profile.
    private Window? screenPage;
    private void ScreenVisibleChanged()
    {
        if (model.ScreenVisible && screenPage is null)
        {
            var page = screenPage = new Window { Title = LinuxStrings.ProfileView_AiCard_7, Content = new ScreenView(model) };
            page.Closed += (_, _) => { screenPage = null; if (model.ScreenVisible) model.ReturnToProfile(); };
            page.Show();
        }
        else if (!model.ScreenVisible && screenPage is { } open) open.Close();
    }
    Window? IInspectorHost.OwnerWindow => null;
    void IInspectorHost.EditMember(string id) => ShowMemberEditor();
    void IInspectorHost.EditRoom(string id) => ShowRoomSheet(id);
    void IInspectorHost.OpenChart(string projectId) => ShowLattice()?.OpenChart(projectId);
    // shortcut: no avatar crop sheet on the phone yet, so changing the picture reads as cancelled; upgrade when the crop sheet is ported.
    Task<AvatarCropOutcome?> IInspectorHost.CropAsync(Avalonia.Media.Imaging.Bitmap image, AvatarVariant variant, AvatarCropRect? initialCrop, bool wantsSelection) => Task.FromResult<AvatarCropOutcome?>(null);
    private void ShowWorkGraph()
    {
        if (!model.Connected) return;
        WorkGraphWindow.Open(model, botId => OpenChatAsync(botId, AndroidStrings.PhoneShell_ShowWorkGraph_1)).Show();
    }
    // A member's chat opens over the pages, as from a notification.
    // A decision's chat button also writes the decision into that member's composer; nothing is sent.
    private async Task OpenChatAsync(string botId, string missing, ViewDecision? quote = null)
    {
        var entry = model.Conversations.FirstOrDefault(item => item.Target == new ChatTarget(botId, false));
        if (entry is null) { model.ReportActionError(missing); return; }
        await OpenConversationAsync(entry, quote is null ? null : () =>
        {
            model.QuoteDecision(entry.Target, quote.Title ?? "", quote.Context);
            // Posted: the composer takes the draft on a posted model change, and the cursor goes after it.
            Dispatcher.UIThread.Post(() => { composer.Focus(); composer.CaretIndex = composer.Text?.Length ?? 0; });
        });
    }
    private void UpdateApprovalsEntry()
    {
        var view = Approvals.EntryView(approvals.Summary, null);
        approvalsEntry.Content = view.Pending > 0 ? AndroidStrings.PhoneShell_UpdateApprovalsEntry_1(view.Pending) : AndroidStrings.PhoneShell_UpdateApprovalsEntry_2; approvalsEntry.IsEnabled = model.Connected;
        Avalonia.Automation.AutomationProperties.SetName(approvalsEntry, view.Label);
    }

    private void UpdateQuoteBar(bool focus = true)
    {
        var quote = model.Quote;
        quoteBar.IsVisible = quote is not null;
        if (quote is null) return;
        quoteName.Text = (model.QuoteSender(quote) ?? "") + (quote.Part ? AndroidStrings.PhoneShell_UpdateQuoteBar_1 : AndroidStrings.PhoneShell_UpdateQuoteBar_2); quoteText.Text = Timeline.QuoteBody(quote).ReplaceLineEndings(" ");
        if (focus) composer.Focus();
    }

    // The system picker hands over content URIs, not paths: each chosen image is copied to the app's cache and attached from there (Workspace reads files by path).
    private async Task AttachAsync()
    {
        if (TopLevel.GetTopLevel(this) is not { } top) return;
        try
        {
            var files = await top.StorageProvider.OpenFilePickerAsync(new Avalonia.Platform.Storage.FilePickerOpenOptions { Title = AndroidStrings.PhoneShell_AttachAsync_1, AllowMultiple = true });
            var paths = new List<string>();
            foreach (var file in files)
            {
                // The file keeps its own name (it is sent under it); the folder keeps copies apart.
                var path = Path.Combine(Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"))).FullName, file.Name);
                await using (var source = await file.OpenReadAsync()) await using (var target = File.Create(path)) await source.CopyToAsync(target);
                paths.Add(path);
            }
            if (paths.Count != 0) await model.AttachFilesAsync(paths.ToArray());
        }
        catch (Exception error) { model.ReportDraftError(AndroidStrings.PhoneShell_AttachAsync_2(UserError.Text(error))); }
    }

    private void UpdateAttachments()
    {
        attach.IsEnabled = model.CanAttach;
        var previews = model.Attachments; var key = string.Join('|', previews.Select(item => item.Data.GetHashCode()));
        attachmentScroll.IsVisible = previews.Length != 0;
        if (key == attachmentKey) return;
        attachmentKey = key; attachments.Children.Clear();
        foreach (var item in previews)
        {
            var remove = new Button { Classes = { "plain" }, Width = 24, Height = 24, Padding = default, CornerRadius = new CornerRadius(12), Background = new SolidColorBrush(Color.Parse("#BF21293D")), BorderBrush = Brushes.White, BorderThickness = new Thickness(1.5), HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top, Content = Icons.Draw(Icons.Close, 10, Brushes.White) };
            Avalonia.Automation.AutomationProperties.SetName(remove, AndroidStrings.PhoneShell_A11y_RemoveAttachment);
            var data = item.Data; remove.Click += (_, _) => model.RemoveAttachment(data);
            var tile = new Border { CornerRadius = new CornerRadius(12), ClipToBounds = true, Width = 64, Height = 64, Child = AttachmentTile.Content(item, 64) };
            attachments.Children.Add(new Grid { Margin = new Thickness(0, 4, 10, 8), Width = 64, Height = 64, Children = { tile, remove } });
        }
    }

    // ---- IMessageHost: the cards of the conversation ask the shell for these ----
    // A sheet that saves (the forward sheet's 転送) shows its own button label in the header and enables it as the sheet says.
    public void OpenSheet(string heading, Control content)
    {
        CloseSheet();
        sheetTitle.Text = heading; sheetBody.Content = content; sheetLayer.IsVisible = true;
        if (content is ISheetSave save) { sheetSaving = save; save.CanSaveChanged += SheetSaveChanged; sheetSave.IsVisible = true; SheetSaveChanged(); }
    }
    private void SheetSaveChanged() { if (sheetSaving is { } save) { sheetSave.IsEnabled = save.CanSave; sheetSave.Content = save.SaveLabel; } }
    public void CloseSheet()
    {
        if (sheetSaving is { } save) save.CanSaveChanged -= SheetSaveChanged;
        sheetSaving = null; sheetSave.IsVisible = false; sheetBody.Content = null; sheetLayer.IsVisible = false;
    }
    public DestinationSheet ShowForwardSheet(TimelineMessage message) { CloseSheet(); var view = DestinationSheet.Forward(model, message, CloseSheet); OpenSheet(AndroidStrings.PhoneShell_ShowForwardSheet_1, view); return view; }
    public void ShowPeerSheet(TimelineMessage message) { CloseSheet(); OpenSheet(AndroidStrings.PhoneShell_ShowPeerSheet_1, new PeerMessageView(model, message)); }
    public ImageGallery ShowGallery(string[] paths, int initial)
    {
        galleryLayer.Children.Clear();
        var gallery = new ImageGallery(model, paths, initial, CloseGallery); galleryLayer.Children.Add(gallery); galleryLayer.IsVisible = true;
        return gallery;
    }
    private void CloseGallery() { galleryLayer.Children.Clear(); galleryLayer.IsVisible = false; }

    private string Detail => (string)detail.Value!;
    private void ShowList() { detail.Send("LIST"); ApplyDetail(); }
    private void ShowConversation() { detail.Send("CONVERSATION"); ApplyDetail(); }
    private void ApplyDetail()
    {
        conversationPage.IsVisible = Detail == "conversation"; settingsPage.IsVisible = Detail == "settings";
        if (Detail != "settings") EndSettings();   // a hidden approve panel must not take a join link
        UpdateViewing();
    }
    // A page may refuse to close (the settings window while it works): the conversation and the selection then stay, as in the Linux window.
    private bool ClearPages()
    {
        CloseAllPages();
        if (pages.Count == 0) return true;
        model.ReportActionError(LinuxStrings.MainWindow_Select_1); return false;
    }
    // Where the list, the detail and the pages go. Two columns from a 600 dp smallest width: a phone in landscape and the soft keyboard do not change it.
    private void Place()
    {
        wide = MainActivity.Current.Resources!.Configuration!.SmallestScreenWidthDp >= 600;
        var side = wide ? Math.Clamp(Bounds.Width * .4, 280, 340) : 0;
        var detail = new Thickness(side, 0, 0, 0);
        listPage.Width = wide ? side : double.NaN; listPage.HorizontalAlignment = wide ? HorizontalAlignment.Left : HorizontalAlignment.Stretch;
        listPage.IsVisible = wide || !conversationPage.IsVisible && !settingsPage.IsVisible;
        conversationPage.Margin = settingsPage.Margin = welcome.Margin = detail;
        welcome.IsVisible = wide && !settingsPage.IsVisible && (!conversationPage.IsVisible || model.Selected is null);
        // A member editor anywhere in the stack keeps the whole window: a tap in the list must not discard its draft.
        pageLayer.Margin = pages.Any(page => page is MemberEditorWindow) ? default : detail;
        // The workspace panel is a native view that draws over everything: hidden, not destroyed, while something covers the page.
        pageBody.IsVisible = !(sheetLayer.IsVisible || galleryLayer.IsVisible || startupHost.IsVisible || deletedLayer.IsVisible);
        back.IsVisible = settingsBack.IsVisible = !wide;
        ((Control)((Grid)settingsBack.Parent!).Children[1]).Margin = new Thickness(wide ? 20 : 0, 0, 0, 0);
        title.Margin = new Thickness(wide ? 16 : 0, 0, 0, 0);
        foreach (var (target, row) in rows) row.Classes.Set("selected", wide && conversationPage.IsVisible && model.Selected?.Target == target);
    }
    // A notification for the conversation on screen shows no banner (iOS rule); anything over it (a page, a sheet) is not that conversation.
    private void UpdateViewing()
    {
        Place();
        PushRouter.Viewing = conversationPage.IsVisible && pages.Count == 0 && model.Selected is { } entry ? entry.Target : null;
    }

    // A tap on a notification (or a message that arrived before the connection): open its conversation once connected; another server's message is dropped.
    private async void RoutePush()
    {
        if (!model.Connected) return;
        var target = PushRouter.Take();
        if (target is null) return;
        if (!PushRouter.IsCurrentServer(target.Server)) return;
        // The update notice (kind update): the Update page of the settings, nothing is updated by itself.
        if (target.Kind == "update") { CloseAllPages(); CloseSheet(); await ShowDetailedSettingsAsync(BellTeam.Linux.SettingsPage.Update); return; }
        if (target.Conversation is not { } conversation) return;
        var entry = model.Conversations.FirstOrDefault(item => item.Target == conversation);
        if (entry is null) { model.ReportActionError(AndroidStrings.PhoneShell_RoutePush_1); return; }
        CloseSheet(); await OpenConversationAsync(entry);
    }
    // The QR's link opened this app (1.49): show the settings page, whose account card answers it. Before the connection, the Connected change below calls this again.
    private void RouteJoin()
    {
        if (!model.Connected || !JoinLink.HasPending) return;
        if (settingsPage.IsVisible) return;   // the open settings page's approve panel takes the link; rebuilding the page let the dying panel take it, with nobody to ask
        CloseAllPages(); CloseSheet(); ShowSettings();
    }
    private void ShowSettings()
    {
        if (!model.Connected) { ShowStartup(StartupPhase.Setup); return; }
        var open = settingsPage.IsVisible && settingsBody is not null;
        if (!ClearPages() || open) return;   // already open: not rebuilt, typed text and scroll stay
        EndSettings();
        settingsLife = CancellationTokenSource.CreateLinkedTokenSource(model.ConnectionToken);
        settingsBody = new PhoneSettingsPage(model, access, tokens, () => ShowStartup(StartupPhase.Setup), async () => { var end = HomeSessionEnd.Begin(model, tokens); await PushRegistration.UnregisterAsync(model); if (await end.EndAsync()) { access.SignOut(); ShowList(); model.SignOut(); } }, ShowDetailedSettings, settingsLife.Token); Grid.SetRow(settingsBody, 1); settingsBody.MaxWidth = 720; settingsPage.Children.Add(settingsBody);
        detail.Send("SETTINGS"); ApplyDetail();
    }
    // The page's reads end when it is left.
    private void EndSettings() { settingsLife?.Cancel(); settingsLife = null; if (settingsBody is not null) { settingsPage.Children.Remove(settingsBody); settingsBody = null; } }

    // a471-linux-android-older-button: there is no button; older pages are read from the scroll motion (machine-stream.md "History pages of a long stream", the same spec and the same
    // HistoryPaging as the Linux window): while less than max(1 screen, 2 s of the scroll speed) of drawn height is above the view (the open reads one only while the drawn rows do not fill one screen). Fullness is what is drawn (the Fill rule): a page of folded rows draws almost nothing but still adds rows, so it does not end the loop. A failed page leaves its error and the next scroll movement asks again.
    private double scrollSpeed; private long lastScrollUp; private bool loadingOlder, prefetching;
    private void NoteScrollUp(ScrollChangedEventArgs args)
    {
        if (args.OffsetDelta.Y >= 0 || args.ExtentDelta.Y != 0 || Math.Abs(messageScroll.Offset.Y - messageColumn.JumpedTo) < 0.5) return;   // a move that comes with an extent change is the anchor or a new row, not the Owner's
        var now = Environment.TickCount64; var seconds = Math.Max(0.016, (now - lastScrollUp) / 1000.0);
        scrollSpeed = (ScrollSpeed - args.OffsetDelta.Y / seconds) / 2; lastScrollUp = now;
    }
    private double ScrollSpeed => Environment.TickCount64 - lastScrollUp < 500 ? scrollSpeed : 0;
    private void ShowLatestButton()
    {
        var atBottom = !shown.HasNewer && messageScroll.Extent.Height - messageScroll.Viewport.Height - messageScroll.Offset.Y < 80;
        if (atBottom) unreadNew = false;
        Avalonia.Automation.AutomationProperties.SetName(latest, unreadNew ? AndroidStrings.PhoneShell_ShowLatestButton_1 : AndroidStrings.PhoneShell_latest_1);
        latest.IsVisible = !(atBottom && !unreadNew) && model.HasSelection && model.Messages.Count != 0;
    }
    // A hidden conversation has no height to fill: it draws and reads nothing until it is shown again.
    private bool CanReadOlder() => model.HasSelection && conversationPage.IsVisible && pages.Count == 0 && (shown.HasHidden || model.HasMore && !model.Loading);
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
                await Dispatcher.UIThread.InvokeAsync(() => { }, DispatcherPriority.Background);   // the new rows are laid out and input is handled before the next page
                if (model.Messages.Count + shown.Count == before && shown.FirstOrDefault()?.Message.Id == oldest) break;   // no row was drawn or read
            }
        }
        finally { prefetching = false; }
    }
    // At the newest (the open, nothing scrolled) an older page is read only while the drawn rows do not fill one screen; once the reader scrolls up, the margin rule applies (machine-stream.md "Fill rule").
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

    private void ModelChanged(string? name)
    {
        switch (name)
        {
            case nameof(LinuxWorkspace.ScreenVisible): ScreenVisibleChanged(); break;
            case nameof(LinuxWorkspace.Connected): UpdateSeatControls(); UpdateApprovalsEntry(); if (model.Connected) { RouteJoin(); RouteShare(); approvals.ReadLinks(); PushRouter.CurrentServer = model.Server; _ = PushRegistration.RegisterAsync(model); RoutePush(); } break;
            case nameof(LinuxWorkspace.Selected): unreadNew = false; title.Text = model.Selected?.Name ?? ""; composer.PlaceholderText = model.Selected is { IsMember: true } who ? LinuxStrings.MainWindow_Composer_To_1(who.Name) : AndroidStrings.PhoneShell_composer_1; edit.IsVisible = model.Selected is not null; exportButton.IsVisible = model.Selected is not null; workspaceButton.IsVisible = model.Selected is not null; screenButton.IsVisible = model.Selected is not null; UpdateSeatControls(); UpdateViewing(); break;
            case nameof(LinuxWorkspace.HasActivity) or nameof(LinuxWorkspace.ActivityRows): workingLine.Set(model.DirectWorkingWord); break;
            case nameof(LinuxWorkspace.Quote): UpdateQuoteBar(); break;
            case nameof(LinuxWorkspace.OwnerName) when model.Quote is not null: UpdateQuoteBar(focus: false); break;
            case nameof(LinuxWorkspace.Attachments) or nameof(LinuxWorkspace.CanAttach): UpdateAttachments(); break;
            case nameof(LinuxWorkspace.NeedsLogin):
                if (!model.NeedsLogin || phase == StartupPhase.SignIn) break;
                ShowStartup(StartupPhase.SignIn); break;
            case nameof(LinuxWorkspace.ConnectionError) or nameof(LinuxWorkspace.ActionError): { var text = model.ActionError ?? model.ConnectionError; status.Text = text; statusStrip.IsVisible = !string.IsNullOrEmpty(text); break; }
            case nameof(LinuxWorkspace.Loading): if (!model.Loading && !loadingOlder) Dispatcher.UIThread.Post(async () => await PrefetchOlderAsync(), DispatcherPriority.Background); break;
            case nameof(LinuxWorkspace.CurrentBotCanStop) or nameof(LinuxWorkspace.StopEnabled):
                stopCurrent.IsVisible = model.CurrentBotCanStop; stopCurrent.IsEnabled = model.StopEnabled; break;
            case nameof(LinuxWorkspace.StopResult):
                var notice = model.StopResult;
                stopNotice.Text = notice?.Message; stopNotice.IsVisible = notice is not null;
                stopNotice.Foreground = notice?.IsError == true ? BellTheme.Red : BellTheme.Violet; break;
            case nameof(LinuxWorkspace.IsRoom) or nameof(LinuxWorkspace.ReplyTargetLabel) or nameof(LinuxWorkspace.Selected): replyTarget.Update(); break;
            case nameof(LinuxWorkspace.SendError): sendError.Text = model.SendError; sendError.IsVisible = !string.IsNullOrEmpty(model.SendError); break;
            case nameof(LinuxWorkspace.DraftText): if (!syncingComposer) { syncingComposer = true; try { composer.Text = model.DraftText; } finally { syncingComposer = false; } } break;
            case nameof(LinuxWorkspace.CanSend) or nameof(LinuxWorkspace.SendLabel): send.IsEnabled = model.CanSend; send.Content = model.SendLabel; break;
        }
    }

    private void UpdateSeatControls()
    {
        var botId = model.Connected && model.Selected is { Target: { IsRoom: false } target } ? target.Id : null;
        goalPill.Attach(model, botId, this);
        seatControlBar.Attach(model, botId);
        workingLine.Set(model.DirectWorkingWord);
    }

    private void QueueListRebuild()
    {
        if (listQueued) return; listQueued = true;
        Dispatcher.UIThread.Post(() => { listQueued = false; RebuildList(); }, DispatcherPriority.Background);
    }
    private void RebuildList()
    {
        list.Children.Clear();
        foreach (var group in model.Entries.GroupBy(entry => entry.Group))
        {
            var key = SidebarGroups.Key(group.First().Target.IsRoom);
            list.Children.Add(SidebarGroups.Header(key, group.Key, group.Count(), group.Count(entry => entry.SeatApproval is not null), QueueListRebuild, new Thickness(18, 8, 18, 2)));
            foreach (var entry in group)
            {
                if (rows.TryGetValue(entry.Target, out var row)) row.Update(entry);
                else
                {
                    rows[entry.Target] = row = new ConversationRow(model, entry, Select);
                    // The long-press menu can reach over the right column, where the native panel would draw above it.
                    if (row.ContextMenu is { } menu) { menu.Opened += (_, _) => pageBody.IsVisible = false; menu.Closed += (_, _) => Place(); }
                }
                if (!SidebarGroups.IsFolded(key)) list.Children.Add(row);
            }
        }
        Place();
    }
    private async void Select(ConversationEntry entry) => await OpenConversationAsync(entry);

    // ---- startup: the phases of the Linux MainWindow, without its separate windows ----
    private void ShowStartup(StartupPhase next, string? message = null, SetupState? setup = null)
    {
        phase = next;
        if (next != StartupPhase.Failure) { retry?.Cancel(); retry = null; }
        (startupHost.Child as IDisposable)?.Dispose(); (startupHost.Child as AccessLoginPage)?.End();
        startupHost.Child = next switch
        {
            StartupPhase.Ready => null,
            StartupPhase.Checking => new StartupOpeningView(),
            StartupPhase.Failure => new StartupFailureView(message, () => _ = ConnectAsync(model.Server), () => ShowStartup(StartupPhase.Setup)),
            StartupPhase.Setup => new ServerSetupView(ConnectToAddress, () => OpenSheet(LinuxStrings.MainWindow_ShowServerGuide_1, new ServerGuideView()), model.Server),   // F13: the guide button opens the guide
            StartupPhase.Paywall => new PaywallView(() => _ = ConnectAsync(model.Server), () => ShowStartup(StartupPhase.Setup)),
            StartupPhase.SignIn => model.SessionLoginRequired ? SessionSignIn() : new AccessLoginPage(access, ServerOrigin.Parse(model.Server), () => _ = ConnectAsync(model.Server), () => ShowStartup(StartupPhase.Setup)),
            _ => new OnboardingView(new SetupApi(model.Management.Api), setup!, async ready => { await model.ReconnectAsync(); await EnterAsync(generation, ready); }, () => ShowStartup(StartupPhase.Setup), model.ConnectionToken, key => model.Planning.SaveFeatureAsync("openCodeCredit", true, new() { ["apiKey"] = key }, model.ConnectionToken))
        };
        startupHost.IsVisible = next != StartupPhase.Ready;
    }
    // a485: the server's own login (the code screen); the token it refused is deleted, a token it merely could not judge (503) never reaches here.
    private Control SessionSignIn()
    {
        var origin = ServerOrigin.Parse(model.Server); tokens.Clear(origin);
        return new ConnectView(new BellApi(origin, cookies: access.Cookies), origin, tokens, () => _ = ConnectAsync(model.Server), () => ShowStartup(StartupPhase.Setup));
    }
    private async void ConnectToAddress(string text)
    {
        Uri origin;
        try { origin = ServerOrigin.Parse(text); }
        catch (ArgumentException error) { ShowStartup(StartupPhase.Failure, error.Message); return; }
        settings.Save(settings.Load() with { ServerUrl = origin.AbsoluteUri });
        await PushRegistration.UnregisterAsync(model); // the old server's connection is still open here
        model.SignOut();
        _ = ConnectAsync(origin.AbsoluteUri);
    }
    private async Task ConnectAsync(string address, bool automatic = false)
    {
        retry?.Cancel();
        var mine = ++generation;
        if (!(automatic && phase == StartupPhase.Failure)) ShowStartup(StartupPhase.Checking);
        try
        {
            ServerOrigin.Parse(address);   // a bad address throws before the connection starts
            await model.ConnectAsync(address);
            await EnterAsync(mine);
        }
        catch (ArgumentException error) { if (mine == generation) ShowStartup(StartupPhase.Failure, error.Message); }
    }
    private async Task EnterAsync(int mine, SetupState? known = null)
    {
        var setup = known; var failure = model.ConnectionError;
        if (setup is null && model.Connected && !model.NeedsLogin)
            try { setup = await new SetupApi(model.Management.Api).StatusAsync(model.ConnectionToken); }
            catch (OperationCanceledException) when (model.ConnectionToken.IsCancellationRequested) { return; }
            catch (Exception error) { failure = UserError.Text(error); }
        // a485 7e: the paywall is the server's entitlement answer, read once per entry (a failed read shows the app).
        var paywalled = setup is not null && await new SubscriptionApi(model.Management.Api).PaywalledAsync(model.ConnectionToken);
        if (mine != generation) return;
        var route = StartupRoute.AfterConnect(model.NeedsLogin, model.Connected, setup, paywalled);
        if (route != StartupPhase.Failure) attempt = 0;
        switch (route)
        {
            case StartupPhase.Ready: ShowStartup(StartupPhase.Ready); MainActivity.Current.AskNotificationPermission(); /* F18: asked once the workspace opens, not at launch */ ShowList(); _ = SyncRoleAsync(); if (reopenSettings) { reopenSettings = false; ShowSettings(); } break;
            case StartupPhase.Onboarding: ShowStartup(StartupPhase.Onboarding, setup: setup); break;
            case StartupPhase.SignIn: ShowStartup(StartupPhase.SignIn); break;
            case StartupPhase.Paywall: ShowStartup(StartupPhase.Paywall); break;
            default: ShowStartup(StartupPhase.Failure, failure); if (model.ConnectionRetryable) ScheduleRetry(mine); break;
        }
    }
    // Contract 1.75 11.12: the kept signed add and an unbound parent's start go out on the authenticated connection itself. A failure is not shown here: the Settings role card runs the same read and shows it, and the next connection retries.
    private async Task SyncRoleAsync()
    {
        try { await AccountStore.SyncRoleAsync(model.Management.Api.Origin, access, tokens, CancellationToken.None); }
        catch (Exception) { }
    }
    // The failure page leaves by itself with the Core backoff (no attempt limit); a new connection or page cancels it.
    private void ScheduleRetry(int mine)
    {
        retry?.Cancel(); var source = retry = new CancellationTokenSource(); var step = attempt++;
        _ = Run();
        async Task Run()
        {
            try { await model.RetryDelayAsync(step, source.Token); } catch (OperationCanceledException) { return; }
            if (source.IsCancellationRequested || mine != generation || phase != StartupPhase.Failure) return;
            await ConnectAsync(model.Server, automatic: true);
        }
    }
}
