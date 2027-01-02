using System.Text.Json.Nodes;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using BellTeam.Core;
using Microsoft.Win32;
using System.Windows.Media;

namespace BellTeam.App;

public partial class MainWindow : Window, IInspectorHost
{
    private readonly Workspace model;
    private readonly DesktopAccess? access;
    private readonly DesktopNotifications? notifications;
    private readonly SettingsStore settingsStore;
    // startup-screen.machine.json: which full-window screen is shown; every screen can follow every other.
    private readonly StateMachineRunner startupScreen = new(StateMachines.Load("startup-screen", typeof(MainWindow).Assembly));
    private StartupPhase startup => Enum.Parse<StartupPhase>(startupScreen.Value.GetValue<string>(), ignoreCase: true);
    private int connectGeneration;
    private bool connecting;
    private bool signingOut;
    // The server's session token (app-sessions.md section 4); null keeps none (tests).
    private readonly ISessionTokenStore? tokens;
    private string? lastAddress;
    // Failed startup connections since the last success; the next automatic try waits ReconnectBackoff for this number. A manual try does not reset it.
    private int startupAttempt;
    // startup-retry.machine.json: at most one automatic retry waits.
    private StateMachineRunner? startupRetryMachine;
    private CancellationTokenSource? startupWait;
    private int retryGeneration;
    private StateMachineRunner StartupRetry => startupRetryMachine ??= new(StateMachines.Load("startup-retry", typeof(MainWindow).Assembly), new()
    {
        Actions = new Dictionary<string, Action<JsonObject, JsonElement?>>
        {
            ["wait"] = (_, _) => _ = WaitForRetryAsync(startupWait = new(), retryGeneration, startupAttempt++),
            ["cancel"] = (_, _) => { startupWait?.Cancel(); startupWait?.Dispose(); startupWait = null; },
        },
    });
    // Off for the render seams, which capture a screen and must not move on by themselves.
    public bool AutoRetry { get; set; } = true;
    // Asked before the failure page leaves for the server entry; the checks answer without a dialog.
    public Func<bool>? ConfirmServerChange { get; set; }
    private bool inspectorVisible = true;
    private EditorWindow? page;
    private readonly List<Action> unhook = [];
    // Set while the language switch replaces this window by a new one on the same workspace: the shared approval-box device must survive the close.
    public bool Reloading { get; set; }
    private bool loadingOlder;
    private bool unreadNew; // a message arrived while the reader was away from the bottom
    public Task PageReady { get; private set; } = Task.CompletedTask;
    public MainWindow(Workspace model, bool persistPlacement = true, DesktopAccess? access = null, DesktopNotifications? notifications = null, SettingsStore? settings = null, ApprovalBoxDevice? approvalBox = null, ISessionTokenStore? tokens = null)
    {
        this.tokens = tokens;
        this.model = model; settingsStore = settings ?? new SettingsStore(SettingsStore.UserDirectory);
        this.access = access;        this.notifications = notifications;
        SetResourceReference(StyleProperty, typeof(Window));
        InitializeComponent(); ProfilePanel.Host = this; LayoutUpdated += (_, _) => FitSidebar();
        DataContext = model;
        this.approvalBox = approvalBox;
        approvals = new ApprovalsHub(model, device: approvalBox?.Device) { Show = decisionId => ShowApprovals(decisionId), OpenChart = (project, card) => ShowLattice()?.OpenCard(project, card), OpenChat = (botId, decision) => { if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal; Activate(); _ = OpenFromDecisionAsync(botId, decision); } };
        ApprovalsHub.Current = approvals; ApprovalsEntry.Attach(approvals); approvalBox?.Attach(approvals);
        if (notifications is not null) { System.ComponentModel.PropertyChangedEventHandler onNotifications = (_, args) => { if (args.PropertyName == nameof(DesktopNotifications.Error) && notifications.Error is { } error) Dispatcher.Invoke(() => model.ReportActionError(error)); }; notifications.PropertyChanged += onNotifications; unhook.Add(() => notifications.PropertyChanged -= onNotifications); }
        Action<MessageNotification> onArrived = async message =>
        {
            if (notifications?.Enabled != true || IsActive && page is null && model.Selected?.Target == message.Target) return;
            await notifications.NotifyAsync(message);
            if (!notifications.Enabled) model.ReportActionError(notifications.Status);
        };
        model.MessageArrived += onArrived; unhook.Add(() => model.MessageArrived -= onArrived);
        UpdateWelcome(); ProfileLayout();
        System.Collections.Specialized.NotifyCollectionChangedEventHandler onMessages = (_, _) => UpdateWelcome(); model.Messages.CollectionChanged += onMessages; unhook.Add(() => model.Messages.CollectionChanged -= onMessages);
        shown = new MessageWindow(model.Messages); MessageList.ItemsSource = shown; unhook.Add(shown.Detach);
        MessageHost.Rows = MessageList; MessageHost.HasNewer = () => shown.HasNewer; MarkdownView.OpenPath = path => ShowWorkspace(path); model.BrowserSessionOpened += BrowserSessionOpened; unhook.Add(() => model.BrowserSessionOpened -= BrowserSessionOpened);
        MessageScroll.ScrollChanged += async (_, args) =>
        {
            if (!ReferenceEquals(args.OriginalSource, MessageScroll)) return;
            shown.SetFollowing(MessageHost.IsNewest);
            FillBelow();
            ShowLatestButton();
            NoteScrollUp(args);
            await PrefetchOlderAsync();
        };
        ConversationList.PreviewMouseDown += (_, args) => { if (page is not null && args.OriginalSource is DependencyObject target && ItemsControl.ContainerFromElement(ConversationList, target) is ListBoxItem) ShowConversation(); };
        Closed += (_, _) => { foreach (var remove in unhook) remove(); approvals.Dispose(); if (approvalBox is not null && !Reloading) _ = approvalBox.DisposeAsync().AsTask(); CancelStartupRetry(); CloseGallery(); page?.Close(); sheetContent?.Dispose(); (UpdateSheetHost.Content as IDisposable)?.Dispose(); (StartupHost.Child as IDisposable)?.Dispose(); };
        Closing += (_, args) => { if (!Reloading && page?.CanNavigateAway == false) args.Cancel = true; };
        DataObject.AddPastingHandler(Composer, Composer_Pasting);
        // a471-open-newest: the view is anchored to the newest end (BottomAnchoredScroller), so a new row at the end moves nothing to follow. Opening or sending anchors it there again; a reader elsewhere is told.
        Action<bool> onScrollToBottom = force => { if (force) { shown.ShowNewest(); MessageHost.FollowNewest(); } else if (!MessageHost.IsNewest) { unreadNew = true; ShowLatestButton(); } };
        model.ScrollToBottom += onScrollToBottom; unhook.Add(() => model.ScrollToBottom -= onScrollToBottom);
        Action<string, ReplyReference?> onScrollToMessage = (id, quote) => Dispatcher.BeginInvoke(() => ScrollToMessageRow(id, quote), System.Windows.Threading.DispatcherPriority.ApplicationIdle);
        model.ScrollToMessage += onScrollToMessage; unhook.Add(() => model.ScrollToMessage -= onScrollToMessage);
        System.ComponentModel.PropertyChangedEventHandler onModelChanged = (_, args) =>
        {
            if (args.PropertyName is nameof(Workspace.Quote) or nameof(Workspace.OwnerName)) UpdateQuoteBar();
            // Mac requireLogin: whenever the server asks for a login, the login screen takes the window.
            if (args.PropertyName == nameof(Workspace.NeedsLogin) && model.NeedsLogin && !connecting) { if (Dispatcher.CheckAccess()) RouteToLogin(); else Dispatcher.BeginInvoke(RouteToLogin); }
            if (args.PropertyName == nameof(Workspace.Connected)) { if (model.Connected) _ = RefreshUpdateNoticeAsync(); else { UpdateBadge.Visibility = Visibility.Collapsed; CloseMemberWindows(); } Dispatcher.BeginInvoke(UpdateStrip); }
            // Without a selection (the welcome screen) there is no inspector column, as on the Mac.
            if (args.PropertyName == nameof(Workspace.IsRoom) && inspectorVisible && page is null) ProfileLayout();
            if (args.PropertyName == nameof(Workspace.Selected) && page is null) ProfileLayout();
            if (args.PropertyName is nameof(Workspace.Selected) or nameof(Workspace.Connected)) UpdateGoalBar();
            if (args.PropertyName is nameof(Workspace.Loading) or nameof(Workspace.Selected) or nameof(Workspace.LoadFailed) or nameof(Workspace.HasActivity)) UpdateWelcome();
            // a471-thinking-windows: the first page may not fill the screen; older rows are otherwise read only by scrolling up (nothing is read ahead once one screen is drawn).
            if (args.PropertyName == nameof(Workspace.Loading) && !model.Loading) Dispatcher.BeginInvoke(async () => await PrefetchOlderAsync(), System.Windows.Threading.DispatcherPriority.ApplicationIdle);
            if (args.PropertyName is nameof(Workspace.Selected)) unreadNew = false;
            if (args.PropertyName == nameof(Workspace.StopResult)) ShowStopResult();
            if (args.PropertyName is nameof(Workspace.ConnectionError) or nameof(Workspace.ActionError)) { UpdateStrip(); ReconnectButton.Visibility = model.ConnectionError is null || model.Server.Length == 0 ? Visibility.Collapsed : Visibility.Visible; ConnectionButton.Visibility = model.ConnectionError is null ? Visibility.Collapsed : Visibility.Visible; }
        };
        model.PropertyChanged += onModelChanged; unhook.Add(() => model.PropertyChanged -= onModelChanged);
        Action onUpdates = () => _ = RefreshUpdateNoticeAsync(); model.UpdatesChanged += onUpdates; unhook.Add(() => model.UpdatesChanged -= onUpdates);
        // a485 7c: a request for this app's hand arrives on the stream; a failed read is tried again when the stream next reads everything.
        PreviewKeyDown += Window_KeyDown;
        // The touch keyboard follows keyboard focus; it is closed after an accepted send only when the last pointer was a finger or pen.
        PreviewTouchDown += (_, _) => touchDriven = true;
        PreviewMouseDown += (_, e) => touchDriven = e.StylusDevice is not null;
        Action onSendAccepted = () => { if (touchDriven && Composer.IsKeyboardFocused) Keyboard.ClearFocus(); }; model.SendAccepted += onSendAccepted; unhook.Add(() => model.SendAccepted -= onSendAccepted);
        // Mac scenePhase .active: coming back to the window reads the goals again.
        Activated += (_, _) => { GoalBar.Reload(); (page as GoalsWindow)?.Reload(); _ = CheckRevokedAsync(); };
        StateChanged += (_, _) => { model.ScreenReading = WindowState != WindowState.Minimized; if (WindowState == WindowState.Minimized) model.ReturnToProfile(); };
        if (persistPlacement)
        {
            var saved = settingsStore.Load(); DisplayPreference.Current = saved.ConversationOpening;
            var placement = saved.Window;
            if (placement is not null)
            {
                Width = Math.Max(MinWidth, placement.Width); Height = Math.Max(MinHeight, placement.Height);
                Left = placement.Left; Top = placement.Top;
                var desktop = new Rect(SystemParameters.VirtualScreenLeft, SystemParameters.VirtualScreenTop, SystemParameters.VirtualScreenWidth, SystemParameters.VirtualScreenHeight);
                if (!desktop.IntersectsWith(new Rect(Left, Top, Width, Height))) { Left = desktop.Left + 30; Top = desktop.Top + 30; }
                WindowStartupLocation = WindowStartupLocation.Manual;
                if (placement.Maximized) WindowState = WindowState.Maximized;
            }
            Closing += (_, _) =>
            {
                var store = settingsStore;
                var bounds = RestoreBounds;
                try { store.Save(store.Load() with { Window = new(bounds.Left, bounds.Top, bounds.Width, bounds.Height, WindowState == WindowState.Maximized) }); }
                catch (Exception error) { MessageBox.Show(this, AppStrings.MainWindow_xaml_MainWindow_1(UserError.Text(error)), "BellTeam"); }
            };
        }
    }
    private async void Conversation_Changed(object sender, SelectionChangedEventArgs e)
    {
        if (ConversationList.SelectedItem is ConversationEntry entry && model.Selected?.Target != entry.Target)
        {
            ShowConversation();
            await model.SelectAsync(entry);
            if (model.Selected?.Target == entry.Target && page is null && openWorkspaces.TryGetValue((entry.Target.IsRoom, entry.Target.Id), out var saved)) ShowWorkspace(saved.Path, saved.Tab);
        }
    }
    private void Row_ContextMenuOpening(object sender, ContextMenuEventArgs e) { if (sender is FrameworkElement { DataContext: ConversationEntry { CanPin: false } }) e.Handled = true; }
    // a480: one PATCH per click, never resent on failure (a repeat gives the same result); the roster comes back in the server's order.
    private static bool? RoomGroup(object sender) => (sender as FrameworkElement)?.DataContext is System.Windows.Data.CollectionViewGroup group ? group.Items.OfType<ConversationEntry>().FirstOrDefault()?.Target.IsRoom : null;
    private void Fold_Loaded(object sender, RoutedEventArgs e)
    {
        if (RoomGroup(sender) is not { } rooms) return;
        try { ((System.Windows.Controls.Primitives.ToggleButton)sender).IsChecked = !SidebarFold.IsExpanded(rooms); }
        catch (Exception error) { model.ReportActionError(AppStrings.SettingsPages_DisplayPage_5(UserError.Text(error))); }
    }
    private void Fold_Click(object sender, RoutedEventArgs e)
    {
        if (RoomGroup(sender) is not { } rooms) return;
        try { SidebarFold.Set(rooms, ((System.Windows.Controls.Primitives.ToggleButton)sender).IsChecked != true); }
        catch (Exception error) { model.ReportActionError(AppStrings.SettingsPages_DisplayPage_5(UserError.Text(error))); }
    }
    private async void Pin_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { DataContext: ConversationEntry entry }) return;
        try { await (entry.Target.IsRoom ? model.SetRoomPinnedAsync(entry.Target.Id, !entry.Pinned) : model.SetPinnedAsync(entry.Target.Id, !entry.Pinned)); }
        catch (Exception error) when (error is not OperationCanceledException) { model.ReportActionError(AppStrings.MainWindow_xaml_Pin_Click_1(UserError.Text(error))); }
    }
    private bool touchDriven;
    private async void Send_Click(object sender, RoutedEventArgs e) => await model.SendAsync();
    private async void SeatTab_Click(object sender, RoutedEventArgs e) { if (sender is FrameworkElement { DataContext: ChatSeatTab tab }) await model.SelectSeatAsync(tab.Seat); }
    // a471-scrollback (machine-stream.md "History pages of a long stream"): older pages are read from the scroll motion, before the Owner runs out of rows, never only when the list is empty.
    // Speed is how fast the view moves up (px/s, smoothed); only a user's move counts (a move that comes with an extent change is the anchor or a new row).
    private double scrollSpeed; private long lastScrollUp;
    private void NoteScrollUp(ScrollChangedEventArgs args)
    {
        if (args.VerticalChange >= 0 || args.ExtentHeightChange != 0) return;
        var now = Environment.TickCount64; var seconds = Math.Max(0.016, (now - lastScrollUp) / 1000.0);
        scrollSpeed = (ScrollSpeed + -args.VerticalChange / seconds) / 2; lastScrollUp = now;
    }
    // A scroll that stopped half a second ago has no speed.
    private double ScrollSpeed => Environment.TickCount64 - lastScrollUp < 500 ? scrollSpeed : 0;
    private readonly MessageWindow shown;
    // F5: rows already held but not drawn are drawn first (a step at a time); only then is an older page read.
    private bool CanReadOlder() => page is null && ConversationArea.Visibility == Visibility.Visible && model.Selected is not null && (shown.HasHidden || model.HasMore && !model.Loading);
    // The one loop for the first screen and every scroll-back (machine-stream.md "Fill rule"): read older pages while less than the margin is DRAWN above the view; a page that draws almost
    // nothing (all folded) still adds rows, so it does not end the loop. A failed page leaves its error and the loop ends (the count did not grow); the next scroll movement asks again.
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
                await System.Windows.Threading.Dispatcher.Yield(System.Windows.Threading.DispatcherPriority.Background); // the new rows are laid out and input is handled before the next page
                MessageScroll.UpdateLayout();
                if (model.Messages.Count + shown.Count == before && shown.FirstOrDefault()?.Message.Id == oldest) break; // no page landed (a failed read leaves its error); a folded page merges into the oldest run, which still changes its first row
            }
        }
        finally { prefetching = false; }
    }
    private bool prefetching;
    // F96, the Fill rule downward: draw newer held rows while less than one screen is drawn below the view. Each step adds rows, so it ends.
    // The rows are laid out between steps: ScrollChanged comes from inside a layout pass, where the sizes are still the old ones.
    private async void FillBelow()
    {
        if (fillingBelow || !shown.HasNewer) return;
        fillingBelow = true;
        try
        {
            while (true)
            {
                await System.Windows.Threading.Dispatcher.Yield(System.Windows.Threading.DispatcherPriority.Background);
                MessageScroll.UpdateLayout();
                if (!shown.HasNewer || MessageHost.ExtentHeight - MessageHost.VerticalOffset >= 2 * MessageHost.ViewportHeight) break;
                shown.GrowNewer();
            }
        }
        finally { fillingBelow = false; }
    }
    private bool fillingBelow;
    // At the newest (the open, nothing scrolled) an older page is read only while the drawn rows do not fill one screen; once the reader scrolls up, the margin rule applies (machine-stream.md "Fill rule").
    private bool NeedsOlder() => MessageHost.IsNewest
        ? HistoryPaging.NeedsFirstScreen(MessageList.ActualHeight, MessageScroll.ViewportHeight)
        : HistoryPaging.NeedsOlderPage(MessageScroll.VerticalOffset, MessageScroll.ViewportHeight, ScrollSpeed);
    private async Task LoadOlderPreservingPositionAsync()
    {
        if (loadingOlder) return;
        loadingOlder = true;
        try { if (shown.HasHidden) shown.Grow(); else await model.LoadOlderAsync(); }
        finally { loadingOlder = false; }
    }
    private async void Reconnect_Click(object sender, RoutedEventArgs e) { if (page?.CanNavigateAway == false || model.Server.Length == 0) return; ShowConversation(); await ConnectAsync(model.Server); }
    private async void Export_Click(object sender, RoutedEventArgs e)
    {
        if (model.Selected is not { } entry) return;
        var dialog = new SaveFileDialog { FileName = $"BellTeam-{entry.Target.Id}.json", Filter = AppStrings.MainWindow_xaml_Export_Click_1, DefaultExt = ".json" };
        if (dialog.ShowDialog(this) == true) await model.ExportAsync(dialog.FileName);
    }
    private async void Attach_Click(object sender, RoutedEventArgs e)
    {
        var dialog = new OpenFileDialog { Filter = AppStrings.MainWindow_xaml_Attach_Click_3, Multiselect = true, Title = AppStrings.MainWindow_xaml_Attach_Click_2 };
        if (dialog.ShowDialog(this) == true) await model.AttachFilesAsync(dialog.FileNames);
    }
    private void RemoveImage_Click(object sender, RoutedEventArgs e) { if (sender is Button { Tag: ImageAttachment image }) model.RemoveAttachment(image); }
    private void Images_DragOver(object sender, DragEventArgs e)
    {
        if (e.Data.GetDataPresent(DataFormats.FileDrop)) { e.Effects = model.CanAttach ? DragDropEffects.Copy : DragDropEffects.None; e.Handled = true; }
    }
    private async void Images_Drop(object sender, DragEventArgs e)
    {
        if (e.Data.GetData(DataFormats.FileDrop) is string[] paths) { e.Handled = true; await model.AttachFilesAsync(paths); }
    }
    private async void Composer_Pasting(object sender, DataObjectPastingEventArgs e)
    {
        if (e.DataObject.GetData(DataFormats.Bitmap) is System.Windows.Media.Imaging.BitmapSource image)
        {
            e.CancelCommand();
            try { model.AttachClipboardImage(image); } catch (Exception) { model.ReportDraftError(AppStrings.MainWindow_xaml_Composer_Pasting_1); }
        }
        else if (e.DataObject.GetData(DataFormats.FileDrop) is string[] paths) { e.CancelCommand(); await model.AttachFilesAsync(paths); }
    }
    private void CreateRoom_Click(object sender, RoutedEventArgs e) => ShowRoomSheet(null);
    private void CreateMember_Click(object sender, RoutedEventArgs e) => ShowMemberSheet();
    private void OpenMenu_Click(object sender, RoutedEventArgs e) { if (sender is Button { ContextMenu: { } menu } button) { menu.PlacementTarget = button; menu.IsOpen = true; } }
    private void Schedules_Click(object sender, RoutedEventArgs e) => ShowSchedules();
    private void Workspace_Click(object sender, RoutedEventArgs e) => ShowWorkspace(null);
    // A member conversation opens the panel on that member's workspace; a room, or a path clicked in a message, lets the server pick the Bot.
    public void ShowWorkspace(string? path, string? tab = null)
    {
        if (!model.Connected) return;
        var editor = new WorkspacePanelWindow(model, model.Selected is { Target: { IsRoom: false } target } ? target.Id : null, model.Selected is { Target: { IsRoom: true } room } ? room.Id : null, path, tab);
        if (ShowPage(editor) && model.Selected?.Target is { } open) openWorkspaces[(open.IsRoom, open.Id)] = (path, tab);
    }
    // Per Bot/Room: the Workspace stays open across a switch to another conversation and back; only its own close button (or Ctrl+1) clears it.
    private readonly Dictionary<(bool IsRoom, string Id), (string? Path, string? Tab)> openWorkspaces = new();
    private void CloseWorkspace() { if (page is WorkspacePanelWindow && model.Selected?.Target is { } open) openWorkspaces.Remove((open.IsRoom, open.Id)); ShowConversation(); }
    // A Bot's first live browser session (0 -> 1) opens the Workspace on its Browser tab when that Bot (or a room with it) is on screen and no other page is open.
    private void BrowserSessionOpened(BrowserSessionOpened opened) => Dispatcher.BeginInvoke(() =>
    {
        if (!opened.FirstForBot || opened.OwnerBotId is not { } bot || page is not null) return;
        if (model.Selected?.Target is { IsRoom: false } target ? target.Id == bot : model.Selected?.Room?.MemberIds.Contains(bot) == true) ShowWorkspace(null, "browser");
    });
    private void Goals_Click(object sender, RoutedEventArgs e) => ShowGoals();
    private void WorkGraph_Click(object sender, RoutedEventArgs e) => ShowWorkGraph();
    private void Lattice_Click(object sender, RoutedEventArgs e) => ShowLattice();
    private void Settings_Click(object sender, RoutedEventArgs e) => ShowSettings();
    private void Updates_Click(object sender, RoutedEventArgs e) => ShowUpdates();
    // The sidebar Update badge (and an update notification) opens the Update sheet, as on the Mac.
    public void ShowUpdates() => ShowUpdateSheet();
    private UpdateContent? sheetContent;
    public Task SheetReady { get; private set; } = Task.CompletedTask;
    public void ShowUpdateSheet()
    {
        if (!model.Connected) return;
        if (sheetContent is null)
        {
            CloseUpdateSheet(); OpenSheet(AppStrings.MainWindow_xaml_ShowUpdateSheet_1, sheetContent = new UpdateContent(model));
        }
        PageReady = SheetReady = sheetContent.RefreshAsync();
    }
    // Mac PeerMessageSheet in the shared in-window sheet.
    public void ShowPeerSheet(TimelineMessage message)
    {
        CloseUpdateSheet(); OpenSheet(AppStrings.MainWindow_xaml_ShowPeerSheet_1, new PeerMessageView(model, message));
    }
    // 転送: the sheet that picks a destination for one message of this conversation.
    public ForwardView ShowForwardSheet(TimelineMessage message)
    {
        CloseUpdateSheet(); var view = new ForwardView(model, message, CloseUpdateSheet); OpenSheet(AppStrings.ForwardView_SaveLabel_2, view); return view;
    }
    private ISheetSave? sheetSave;
    private void SheetSaveChanged()
    {
        if (sheetSave is null) return;
        UpdateSheetSave.IsEnabled = sheetSave.CanSave; UpdateSheetSave.Content = sheetSave.SaveLabel; UpdateSheetClose.Content = sheetSave.CloseLabel; UpdateSheetClose.IsEnabled = sheetSave.CanClose;
        System.Windows.Automation.AutomationProperties.SetName(UpdateSheetClose, sheetSave.CloseLabel); System.Windows.Automation.AutomationProperties.SetName(UpdateSheetSave, sheetSave.SaveLabel);
    }
    private void UpdateSheetSave_Click(object sender, RoutedEventArgs e) { if (sheetSave is { CanSave: true } save) _ = save.SaveAsync(); }
    private void ReleaseSheetSave()
    {
        if (sheetSave is not null) sheetSave.CanSaveChanged -= SheetSaveChanged;
        sheetSave = null; UpdateSheetSave.Visibility = Visibility.Collapsed; UpdateSheetClose.Content = AppStrings.ApprovalsWindow_NotUsable_1; UpdateSheetSave.Content = AppStrings.EditorForm_SaveLabel_1;
    }
    public void OpenSheet(string title, UIElement content)
    {
        ReleaseSheetSave();
        if (content is ISheetSave save) { sheetSave = save; save.CanSaveChanged += SheetSaveChanged; UpdateSheetSave.Visibility = Visibility.Visible; SheetSaveChanged(); }
        if (content is AvatarActionsView actions) actions.BusyChanged += () => UpdateSheetClose.IsEnabled = !actions.Busy;
        SheetTitle.Text = title; System.Windows.Automation.AutomationProperties.SetName(SheetFrame, title);
        UpdateSheetHost.Content = content; UpdateSheet.Visibility = Visibility.Visible; UpdateSheet.Focus();
    }
    void IInspectorHost.CloseSheet() => CloseUpdateSheet();
    Window? IInspectorHost.OwnerWindow => this;
    public void CloseUpdateSheet()
    {
        CloseCropSheet(null); ReleaseSheetSave();
        switch (UpdateSheetHost.Content) { case AvatarActionsView actions: actions.Dispose(); break; case EditorFormView editor: editor.Dispose(); break; case AccessLoginView login: login.Dispose(); break; }
        UpdateSheetClose.IsEnabled = true;
        sheetContent?.Dispose(); sheetContent = null; UpdateSheetHost.Content = null; UpdateSheet.Visibility = Visibility.Collapsed;
    }
    private void UpdateSheetClose_Click(object sender, RoutedEventArgs e) { if (UpdateSheetHost.Content is AvatarActionsView { Busy: true } || sheetSave is { CanClose: false }) return; CloseUpdateSheet(); }

    // Mac: 追加 opens the new-member and new-room sheets, the profile's edit button the room sheet; a member is edited in a window of its own.
    public void ShowMemberSheet()
    {
        if (!model.Connected) return;
        var view = new MemberEditorView(model, null); OpenEditorSheet(AppStrings.MainWindow_xaml_ShowMemberSheet_1, view); PageReady = SheetReady = ReadyAfter(view.InitializeAsync(), view);
    }
    public void ShowRoomSheet(string? id)
    {
        if (!model.Connected) return;
        var view = new RoomEditorView(model, id); OpenEditorSheet(id is null ? AppStrings.MainWindow_xaml_ShowRoomSheet_1 : AppStrings.MainWindow_xaml_ShowRoomSheet_2, view); PageReady = SheetReady = ReadyAfter(view.InitializeAsync(), view);
    }
    private static async Task ReadyAfter(Task initialize, EditorFormView view) { await initialize; await view.ReadyTask; }
    private void OpenEditorSheet(string title, EditorFormView view) { CloseUpdateSheet(); view.Closer = CloseUpdateSheet; OpenSheet(title, view); }
    // Render seam: the open editor sheet.
    public EditorFormView? OpenEditor => UpdateSheetHost.Content as EditorFormView;
    private readonly Dictionary<string, MemberEditorWindow> memberWindows = [];
    public void EditMember(string id)
    {
        if (!model.Connected) return;
        if (memberWindows.TryGetValue(id, out var open)) { open.Activate(); return; }
        var window = new MemberEditorWindow(model, id) { Owner = this };
        memberWindows[id] = window; window.Closed += (_, _) => memberWindows.Remove(id);
        window.Show(); _ = window.InitializeAsync();
    }
    public void EditRoom(string id) => ShowRoomSheet(id);
    private void CloseMemberWindows() { foreach (var window in memberWindows.Values.ToArray()) window.Close(); }
    // Render seam: the member editor window, built but never shown.

    // The crop sheet: one request at a time. 使用する hands the result back to whoever asked; anything else gives null.
    private TaskCompletionSource<AvatarCropOutcome?>? cropRequest;
    private AvatarCropView? cropView;
    public Task<AvatarCropOutcome?> CropAsync(System.Windows.Media.Imaging.BitmapSource image, AvatarVariant variant, AvatarCropRect? initialCrop, bool wantsSelection)
    {
        CloseCropSheet(null);
        cropView = new AvatarCropView(image, variant, initialCrop, wantsSelection); CropHost.Content = cropView; CropSheet.Visibility = Visibility.Visible; CropSheet.Focus();
        return (cropRequest = new(TaskCreationOptions.RunContinuationsAsynchronously)).Task;
    }
    private void CloseCropSheet(AvatarCropOutcome? outcome)
    {
        var request = cropRequest; cropRequest = null; cropView = null; CropHost.Content = null; CropSheet.Visibility = Visibility.Collapsed;
        request?.TrySetResult(outcome);
    }
    private void CropCancel_Click(object sender, RoutedEventArgs e) => CloseCropSheet(null);
    private void CropUse_Click(object sender, RoutedEventArgs e) { if (cropView?.TryUse() is { } outcome) CloseCropSheet(outcome); }
    // Render seam: the crop sheet over the main window.
    private void UpdateStrip() => ErrorStrip.Visibility = model.ConnectionError is null && model.ActionError is null ? Visibility.Collapsed : Visibility.Visible;

    private async Task RefreshUpdateNoticeAsync()
    {
        var server = model.Server;
        try
        {
            var state = await new UpdateCenter(model.Management.Api, new SettingsStore(SettingsStore.UserDirectory)).InventoryAsync(model.ConnectionToken);
            if (model.Server != server) return;
            if (notifications is not null) await notifications.NotifyUpdatesAsync(server, state.NotificationCandidates);
            // Mac UpdateBadge: shown only while some component has update_available; other states live on the Update page.
            UpdateBadge.Visibility = state.Components.Any(item => item.Comparison.State == "update_available") ? Visibility.Visible : Visibility.Collapsed;
        }
        catch (OperationCanceledException) when (model.ConnectionToken.IsCancellationRequested) { }
        catch (Exception) { if (model.Server == server) UpdateBadge.Visibility = Visibility.Collapsed; }
    }
    // Mac openWindow(id: "work-graph"): its own window; a second open brings the existing one forward. A click on a member opens that chat here (OpenFromWorkGraphAsync).
    public WorkGraphWindow? ShowWorkGraph()
    {
        if (!model.Connected) return null;
        var window = WorkGraphWindow.Open(model, OpenFromWorkGraphAsync);
        if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
        window.Show(); window.Activate();
        return window;
    }
    // Mac openWindow(id: "lattice"): the 工程表 window, one at a time. 会話を開く and 統括と話す open the chat here; the 工程表 window stays (screen-spec user path).
    public LatticeWindow? ShowLattice()
    {
        if (!model.Connected) return null;
        var window = LatticeWindow.Open(model, OpenFromLatticeAsync);
        if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
        window.Show(); window.Activate();
        return window;
    }
    private readonly ApprovalsHub approvals;
    private readonly ApprovalBoxDevice? approvalBox;
    // The 決裁箱 window, one at a time like 工程表: null opens the list, an id opens that decision's 詳細 (the 工程表 詳細's 決裁を開く).
    internal ApprovalsWindow? ShowApprovals(string? decisionId = null)
    {
        if (!model.Connected) return null;
        var window = ApprovalsWindow.Open(approvals);
        if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal;
        window.Show(); window.Activate(); window.Sync();
        if (decisionId is not null) window.Page.Show(decisionId);
        return window;
    }
    public void OpenLatticeChart(string projectId) => ShowLattice()?.OpenChart(projectId);
    public async Task OpenFromLatticeAsync(string botId)
    {
        if (page?.CanNavigateAway == false) { model.ReportActionError(AppStrings.MainWindow_xaml_OpenFromLatticeAsync_1); return; }
        await OpenConversationAsync(new ChatTarget(botId, false), AppStrings.MainWindow_xaml_OpenFromLatticeAsync_2);
    }
    // approval-box-extension "Quote when opening the requester's chat": written to that member's draft by id as soon as the conversation is selected, before its history loads.
    public async Task OpenFromDecisionAsync(string botId, ViewDecision decision)
    {
        var opening = OpenFromLatticeAsync(botId); var target = new ChatTarget(botId, false);
        if (page?.CanNavigateAway != false && model.Selected?.Target == target)
        {
            model.QuoteDecision(target, decision.Title ?? "", decision.Context);
            _ = Dispatcher.BeginInvoke(() => { Composer.Focus(); Composer.CaretIndex = Composer.Text.Length; }, System.Windows.Threading.DispatcherPriority.Input);
        }
        await opening;
    }
    public void ShowGoals() { if (!model.Connected) return; var editor = new GoalsWindow(model, this); if (ShowPage(editor)) PageReady = editor.InitializeAsync(); }
    private void UpdateGoalBar()
    {
        var botId = model.Connected && model.Selected is { Target: { IsRoom: false } target } ? target.Id : null;
        GoalBar.Attach(model, botId, this);
        SeatControlBar.Attach(model, botId);
    }
    public void ShowSchedules() { if (!model.Connected) return; var editor = new SchedulesWindow(model, this); if (ShowPage(editor)) PageReady = editor.InitializeAsync(); }
    // Render seam: the schedule page when it is the open page.
    internal SchedulesWindow? SchedulesPage => page as SchedulesWindow;
    internal SettingsWindow? SettingsPageWindow => page as SettingsWindow;
    public void ShowSettings(SettingsPage page = SettingsPage.Profile) { if (!model.Connected) return; var editor = new SettingsWindow(model, OpenConnectionSettings, notifications, () => _ = SignOutAsync(), () => _ = DeleteAccountAsync()); if (ShowPage(editor)) PageReady = editor.InitializeAsync(page); }
    // The seat launch notice's button: the settings login of the member's harness on its terminal.
    private async void SeatLogin_Click(object sender, RoutedEventArgs e)
    {
        if (model.Selected?.SeatLaunchLogin is not var (terminalId, harness)) return;
        var before = page; ShowSettings(SettingsPage.Terminals);
        if (page == before || SettingsPageWindow is not { } settings) return;
        try { await PageReady; await settings.OpenTerminalLoginAsync(terminalId, harness); }
        catch (Exception error) when (error is not OperationCanceledException) { model.ReportActionError(UserError.Text(error)); }
    }
    private bool ShowPage(EditorWindow editor)
    {
        if (page?.CanNavigateAway == false) { editor.Close(); model.ReportActionError(AppStrings.MainWindow_xaml_ShowPage_1); return false; }
        if (IsLoaded) editor.Owner = this;
        model.ReturnToProfile(); PageHost.Content = null; page?.Close(); page = editor;
        PageHost.Content = editor.AsPage(editor is WorkspacePanelWindow ? CloseWorkspace : ShowConversation); PageArea.Visibility = Visibility.Visible;
        ConversationArea.Visibility = Inspector.Visibility = Visibility.Collapsed; UpdateCornerButtons();
        return true;
    }
    private void ShowConversation()
    {
        if (page?.CanNavigateAway == false) { model.ReportActionError(AppStrings.MainWindow_xaml_ShowPage_1); return; }
        PageHost.Content = null; page?.Close(); page = null; PageArea.Visibility = Visibility.Collapsed;
        ConversationArea.Visibility = Visibility.Visible; ProfileLayout();
    }
    private void ProfileLayout()
    {
        var show = inspectorVisible && model.HasSelection;
        Inspector.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
        InspectorColumn.MinWidth = show ? 260 : 0; InspectorColumn.Width = show ? model.IsRoom ? new GridLength(280) : new GridLength(1, GridUnitType.Star) : new GridLength(0);
        UpdateCornerButtons();
    }
    // A widened sidebar gives way before the other columns: WPF does not shrink a pixel column, it cuts off the right edge.
    private void FitSidebar()
    {
        var width = System.Windows.Controls.Primitives.LayoutInformation.GetLayoutSlot(Root).Width; // ActualWidth grows with the overflow, the slot does not
        if (width == 0) return;
        var inspector = InspectorColumn.Width.IsAbsolute ? InspectorColumn.Width.Value : InspectorColumn.MinWidth;
        SidebarColumn.MaxWidth = Math.Clamp(width - Root.ColumnDefinitions[1].MinWidth - inspector, SidebarColumn.MinWidth, 420);
    }
    // Mac toolbar: the inspector toggle and the export belong to the conversation, so a page (settings, schedules, goals) or an empty window shows neither.
    private void UpdateCornerButtons() => CornerButtons.Visibility = ConversationArea.Visibility == Visibility.Visible && model.HasSelection ? Visibility.Visible : Visibility.Collapsed;
    // Mac ConversationContent: spinner while the first read runs, then the empty or failed state when there is nothing (not even a queue line) to show.
    private void UpdateWelcome()
    {
        var empty = model.HasSelection && model.Messages.Count == 0;
        Welcome.Visibility = model.HasSelection ? Visibility.Collapsed : Visibility.Visible;
        LoadingSpinner.Visibility = empty && model.Loading ? Visibility.Visible : Visibility.Collapsed;
        var idle = empty && !model.Loading && !model.HasActivity;
        EmptyConversation.Visibility = idle && !model.LoadFailed ? Visibility.Visible : Visibility.Collapsed;
        FailedConversation.Visibility = idle && model.LoadFailed ? Visibility.Visible : Visibility.Collapsed;
        EmptyTitle.Text = AppStrings.MainWindow_xaml_UpdateWelcome_1(model.Title);
    }
    private void ShowStopResult()
    {
        var notice = model.StopResult;
        StopNoticeBox.Visibility = notice is null ? Visibility.Collapsed : Visibility.Visible;
        StopNoticeText.Text = notice?.Message ?? "";
        StopNoticeText.Foreground = notice?.IsError == true ? new SolidColorBrush(Color.FromRgb(0xB9, 0x1C, 0x1C)) : (Brush)FindResource("Violet");
    }
    // Jump button: a small circle with a down arrow only; its accessible name is 「新着メッセージ」 once something new arrived while reading older messages, else 「最新へ」; hidden at the bottom.
    private ReplyReference? shownQuote;
    private void UpdateQuoteBar()
    {
        var quote = model.Quote;
        QuoteBar.Visibility = quote is null ? Visibility.Collapsed : Visibility.Visible;
        if (quote is null) { shownQuote = null; return; }
        QuoteBarName.Text = (model.QuoteSender(quote) ?? "") + (quote.Part ? AppStrings.MainWindow_xaml_UpdateQuoteBar_1 : AppStrings.MainWindow_xaml_UpdateQuoteBar_2); QuoteBarText.Text = Timeline.QuoteBody(quote).ReplaceLineEndings(" ");
        if (shownQuote?.Id != quote.Id) Composer.Focus();
        shownQuote = quote;
    }
    private void CancelQuote_Click(object sender, RoutedEventArgs e) { model.CancelQuote(); Composer.Focus(); }
    // A quote tap: the original is loaded (JumpToAsync pages older rows first), so centre its row and pulse it.
    private void ScrollToMessageRow(string id, ReplyReference? quote)
    {
        if (model.Messages.FirstOrDefault(item => item.Message.Id == id) is not { } item) return;
        shown.Include(item); MessageScroll.UpdateLayout();
        if (MessageList.ItemContainerGenerator.ContainerFromItem(item) is not FrameworkElement row) return;
        MessageScroll.UpdateLayout(); MessageHost.Reveal(row);
        MessageScroll.UpdateLayout(); FillBelow(); ShowLatestButton();
        if (VisualTreeHelper.GetChildrenCount(row) > 0 && VisualTreeHelper.GetChild(row, 0) is MessageCard card) card.Flash(quote);
    }
    private void ShowLatestButton()
    {
        var atBottom = MessageHost.IsNewest;
        if (atBottom) unreadNew = false;
        System.Windows.Automation.AutomationProperties.SetName(NewMessagesButton, unreadNew ? AppStrings.MainWindow_xaml_ShowLatestButton_1 : AppStrings.MainWindow_xaml_ShowLatestButton_2);
        NewMessagesBand.Visibility = atBottom && !unreadNew ? Visibility.Collapsed : Visibility.Visible;
    }
    private void NewMessages_Click(object sender, RoutedEventArgs e) { unreadNew = false; shown.ShowNewest(); MessageHost.FollowNewest(); NewMessagesBand.Visibility = Visibility.Collapsed; }
    private async void Reload_Click(object sender, RoutedEventArgs e) { if (model.Selected is { } entry) await model.SelectAsync(entry); }
    private async void StopBot_Click(object sender, RoutedEventArgs e) { if (sender is Button { Tag: ActivityRow { StopBotId: { } id } row }) await model.StopAsync(id, row.Name); }
    private async void StopCurrent_Click(object sender, RoutedEventArgs e) => await model.StopCurrentAsync();
    // room-v2 recipient: デフォルト（統括）, 自動判定（Jev）, 全員, then a check per member (any member checked = those members only).
    private void ReplyTarget_Click(object sender, RoutedEventArgs e)
    {
        if (sender is not Button button) return;
        static TextBlock Check(bool on) => new() { Text = on ? "\uE73E" : "\uEA3A", FontFamily = new FontFamily("Segoe Fluent Icons, Segoe MDL2 Assets") };
        var menu = new ContextMenu { PlacementTarget = button, Placement = System.Windows.Controls.Primitives.PlacementMode.Top };
        foreach (var mode in new[] { RoomSendMode.Default, RoomSendMode.Auto, RoomSendMode.All })
        {
            var item = new MenuItem { Header = model.ModeLabel(mode), Icon = Check(model.SendMode == mode) };
            item.Click += (_, _) => model.SetSendMode(mode); menu.Items.Add(item);
        }
        menu.Items.Add(new Separator());
        // Owner 2026-12-04: ticking members keeps the menu open so several can be chosen in a row; it closes on an outside click, Escape or one of the three modes.
        var ticks = new List<(MenuItem Item, MemberChoice Member)>();
        foreach (var member in model.ReplyMembers.ToArray())
        {
            var item = new MenuItem { Header = member.Name, Icon = Check(member.Selected), StaysOpenOnClick = true };
            item.Click += (_, _) => { model.ToggleReplyMember(member); foreach (var (tick, choice) in ticks) tick.Icon = Check(choice.Selected); }; menu.Items.Add(item); ticks.Add((item, member));
        }
        menu.IsOpen = true;
    }
    // Render seam: the image sheet a tap on the hero image opens.
    public async Task PrepareRenderAsync(bool bottomOfPage = false, bool readingOlder = false)
    {
        // The list realizes its rows (and their avatar tiles) after the first layout; without this pass the wait below finds no tile and the picture is taken before the images arrive.
        await System.Windows.Threading.Dispatcher.Yield(System.Windows.Threading.DispatcherPriority.ContextIdle); Root.UpdateLayout();
        // A roster re-read during the wait replaces entries and starts new avatar loads; wait again until none is still running.
        for (var round = 0; round < 20; round++)
        {
            var loads = Descendants<RemoteImage>(Root).Select(image => image.LoadTask).Append(ProfilePanel.LoadTask).Concat(Descendants<AvatarTile>(Root).Select(tile => tile.LoadTask)).ToArray();
            if (loads.All(load => load.IsCompleted)) break;
            await Task.WhenAll(loads); await System.Windows.Threading.Dispatcher.Yield(System.Windows.Threading.DispatcherPriority.Background); Root.UpdateLayout();
        }
        if (bottomOfPage) page?.ScrollToEndForRender();
        Root.UpdateLayout();
        // images that finished loading changed the height; readingOlder keeps the top so the scroll-to-latest band shows
        if (ConversationArea.Visibility == Visibility.Visible) { if (readingOlder) MessageScroll.ScrollToTop(); else MessageScroll.ScrollToEnd(); Root.UpdateLayout(); }
    }
    private static IEnumerable<T> Descendants<T>(DependencyObject parent) where T : DependencyObject
    {
        for (var index = 0; index < VisualTreeHelper.GetChildrenCount(parent); index++)
        {
            var child = VisualTreeHelper.GetChild(parent, index);
            if (child is T found) yield return found;
            foreach (var nested in Descendants<T>(child)) yield return nested;
        }
    }
    // Settings needs a live connection, so an unreachable saved server is changed from the connection strip.
    private void Connection_Click(object sender, RoutedEventArgs e) => OpenConnectionSettings();
    private void ClearSearch_Click(object sender, RoutedEventArgs e) { model.Search = ""; SearchBox.Focus(); }
    // Mac changeServer: the server entry screen replaces the window. The saved address stays until a new one is entered, so it is offered again.
    public void OpenConnectionSettings()
    {
        if (page?.CanNavigateAway == false) { model.ReportActionError(AppStrings.MainWindow_xaml_OpenConnectionSettings_1); return; }
        ShowConversation(); ShowServerSetup();
    }
    public void ShowServerSetup() => ShowStartup(StartupPhase.Setup);
    // a487, app-sessions.md 7d: the first screen is sign-in and the account; サーバーにつなぐ leaves it for the saved server, or for the address entry when none is saved.
    public void ShowAccount() => ShowStartup(StartupPhase.Account);
    private void ConnectFromAccount() { if (settingsStore.Load().ServerUrl is { Length: > 0 } saved) _ = ConnectAsync(saved); else ShowServerSetup(); }
    // Render seam: the opening screen.
    private async Task SignOutAsync()
    {
        if (!ConfirmationWindow.Ask(AppStrings.Audit_SignOutTitle, AppStrings.Audit_SignOutMessage)) return;
        ShowConversation(); signingOut = true;
        try { await EndHomeSessionAsync(); model.SignOut(); } finally { signingOut = false; }
        try { if (notifications is not null) await notifications.SetEnabledAsync(false, persist: false); if (access is not null) await access.SignOutAsync(); }
        catch (Exception error) { model.ReportActionError(UserError.Text(error)); }
    }
    // Test and render seam: the result alert.
    internal Action<string, string> ShowResult { get; set; } = (title, body) => MessageBox.Show(Application.Current?.MainWindow, body, title, MessageBoxButton.OK);
    // a540 「アカウントを削除」 (docs/architecture/modules/apple/account-deletion.md; words: AccountDeletionText): nothing is held on any BellTeam server, so the deletion is the Approval Box sign-in and device data, notifications, web login,
    // the local sign-out (signOutLocal: provider, subject and the accepted period), the saved address; then the first screen and one result. Other devices are not stopped.
    // The result is told only when every step returned. A step that fails stops here, names what it could not remove and why, and keeps the page: pressing again runs the steps again (each one is safe to repeat).
    // The three reasons the reference allows: a network failure anywhere in the chain, the Approval Box operator answering 5xx, anything else.
    internal static string ReasonOf(Exception error)
    {
        for (var e = error; e is not null; e = e.InnerException)
            if (e is System.Net.Http.HttpRequestException or System.Net.Sockets.SocketException or TimeoutException) return AccountDeletionText.NoNetwork;
        return error is Kitepon.LoginBilling.Desktop.LoginBillingException { Status: >= 500 } ? AccountDeletionText.OperatorUnreachable : AccountDeletionText.NotProcessed;
    }
    internal async Task DeleteAccountAsync()
    {
        signingOut = true;
        try
        {
            (string What, Func<Task> Run)[] steps =
            [
                (AppStrings.MainWindow_xaml_DeleteAccountAsync_1, () => approvalBox?.DeleteLocalDataAsync(CancellationToken.None) ?? Task.CompletedTask),
                (AppStrings.MainWindow_xaml_DeleteAccountAsync_2, () => notifications?.SetEnabledAsync(false, persist: false) ?? Task.CompletedTask),
                (AppStrings.MainWindow_xaml_DeleteAccountAsync_3, () => access?.SignOutAsync() ?? Task.CompletedTask),
                (AppStrings.MainWindow_xaml_DeleteAccountAsync_4, () => { AccountStore.Local.SignOutLocal(); return Task.CompletedTask; }),
                (AppStrings.MainWindow_xaml_DeleteAccountAsync_5, () => { settingsStore.Save(settingsStore.Load() with { ServerUrl = null }); (tokens as DpapiSessionTokenStore)?.DeleteAll(); return Task.CompletedTask; }),
            ];
            foreach (var (what, run) in steps)
            {
                try { await run(); }
                catch (Exception error) { ShowResult(AccountDeletionText.FailedTitle, AccountDeletionText.Failed(what, ReasonOf(error))); return; }
            }
            ShowConversation(); model.SignOut(); ShowAccount();
        }
        finally { signingOut = false; }
        ShowResult(AccountDeletionText.ResultTitle, AccountDeletionText.ResultBody(AccountDeletionText.Cancel));
    }
    // Sign-out of a home server: the app ends its own session (DELETE /api/home/sessions/{id}, the row the server marks current) and forgets the token. A refusal is shown; the token is forgotten either way.
    private async Task EndHomeSessionAsync()
    {
        if (!model.SessionLoginRequired || !model.Connected) return;
        try
        {
            var own = (await model.Planning.HomeSessionsAsync(model.ConnectionToken)).FirstOrDefault(session => session.Current);
            if (own is not null) await model.Planning.EndHomeSessionAsync(own.Id, model.ConnectionToken);
        }
        catch (Exception error) when (error is not OperationCanceledException) { model.ReportActionError(UserError.Text(error)); }
        finally { ForgetToken(); }
    }
    private void ForgetToken() { if (tokens is not null && Uri.TryCreate(model.Server, UriKind.Absolute, out var origin)) tokens.Clear(ServerOrigin.Parse(origin.AbsoluteUri)); }
    // The code screen: the console code goes to the server once; the token it returns is kept and the connection is made again with it. A refusal comes back as the sentence to show.
    private async Task<string?> SubmitCodeAsync(string code)
    {
        var origin = ServerOrigin.Parse(model.Server);
        try
        {
            using var api = AppLanguage.Api(origin, access?.Cookies);
            var answer = await new HomeLoginApi(api).ConsoleAsync(code);
            tokens?.Save(origin, answer.Token!);
        }
        catch (Exception error) when (error is not OperationCanceledException) { return HomeLoginText.Of(error); }
        await ConnectAsync(model.Server, openLogin: false);
        return null;
    }
    private async Task ChangeServerAsync(string address)
    {
        if (address == model.Server) { await ConnectAsync(address); return; }
        connecting = true;
        try { model.SignOut(); if (notifications is not null) await notifications.SetEnabledAsync(false, persist: false); if (access is not null) await access.SignOutAsync(); }
        catch (Exception error) { connecting = false; ShowStartup(StartupPhase.Failure, UserError.Text(error)); return; }
        await ConnectAsync(address);
    }
    // The Setup screen's 続ける: a bad address throws back to the field; the connection itself reports through the phases.
    private void ConnectToAddress(string text)
    {
        var origin = ServerOrigin.Parse(text);
        settingsStore.Save(settingsStore.Load() with { ServerUrl = origin.AbsoluteUri });
        _ = ChangeServerAsync(origin.AbsoluteUri);
    }

    // ---- startup: the Mac RootView phases ----
    public StartupPhase Startup => startup;
    public UIElement? StartupContent => StartupHost.Child;
    private void ShowStartup(StartupPhase phase, string? message = null, SetupState? setup = null)
    {
        startupScreen.Send(phase.ToString());
        if (phase != StartupPhase.Failure) CancelStartupRetry();
        (StartupHost.Child as IDisposable)?.Dispose();
        if (phase != StartupPhase.Ready) CloseUpdateSheet();
        StartupHost.Child = phase switch
        {
            StartupPhase.Ready => null,
            StartupPhase.Checking => new StartupOpeningView(),
            // A manual retry keeps this page (the automatic path) so 「接続しています…」 shows instead of the opening view.
            StartupPhase.Failure => new StartupFailureView(message, Uri.TryCreate(lastAddress ?? model.Server, UriKind.Absolute, out var server) ? server.Host : null, () => ConnectAsync(lastAddress ?? model.Server, true, true), OpenConnectionSettings, () => (ConfirmServerChange ?? AskServerChange)()),
            StartupPhase.Account => new AccountGateView(AccountStore.Local, ConnectFromAccount, () => _ = DeleteAccountAsync()),
            StartupPhase.Setup => new ServerSetupView(ConnectToAddress, ShowServerGuide, model.Server),
                        StartupPhase.SignIn => model.SessionLoginRequired ? new ServerCodeView(SubmitCodeAsync, OpenConnectionSettings) : new LoginView(OpenLoginSheet),
            _ => new OnboardingView(new SetupApi(model.Management.Api), setup!, CompleteOnboardingAsync, OpenConnectionSettings, model.ConnectionToken)
        };
        StartupHost.Visibility = phase == StartupPhase.Ready ? Visibility.Collapsed : Visibility.Visible;
    }
    private bool AskServerChange() { var ask = new ConfirmationWindow(AppStrings.MainWindow_xaml_AskServerChange_1, AppStrings.MainWindow_xaml_AskServerChange_2, AppStrings.OnboardingView_Render_7) { Owner = this }; return ask.ShowDialog() == true; }
    public void ShowServerGuide() { CloseUpdateSheet(); OpenSheet(AppStrings.MainWindow_xaml_ShowServerGuide_1, new ServerGuideView()); }
    private void RouteToLogin() { if (model.NeedsLogin && !connecting && startup != StartupPhase.SignIn) ShowSignIn(!signingOut && model.AuthMode == "cloudflare"); }
    // Mac LoginView opens its login sheet by itself when the server just asked for a login (not after an explicit logout).
    // A home server that asks for a login again has refused the token this app holds (a definite 401): the token goes, so the next start asks for a code instead of replaying it.
    private void ShowSignIn(bool openLogin) { if (model.SessionLoginRequired) ForgetToken(); ShowStartup(StartupPhase.SignIn); if (openLogin) OpenLoginSheet(); }
    private void OpenLoginSheet()
    {
        if (access is null) return;
        try
        {
            var origin = ServerOrigin.Parse(model.Server);
            CloseUpdateSheet();
            OpenSheet(AppStrings.MainWindow_xaml_OpenLoginSheet_1, new AccessLoginView(access, origin, () => { CloseUpdateSheet(); _ = ConnectAsync(model.Server, openLogin: false); }));
        }
        catch (Exception) { (StartupHost.Child as LoginView)?.ShowError(AppStrings.MainWindow_xaml_OpenLoginSheet_2); }
    }
    // Mac bootstrap: opening, then the phase the server's answer decides. A failure retries by itself with the backoff (see ScheduleStartupRetry);
    // 「もう一度試す」 and 再接続 call this again at once. An automatic try keeps the failure page on screen instead of flashing the opening view.
    public async Task ConnectAsync(string address, bool openLogin = true) => await ConnectAsync(address, openLogin, false);
    private async Task ConnectAsync(string address, bool openLogin, bool automatic)
    {
        CancelStartupRetry();
        var generation = ++connectGeneration; connecting = true;
        if (address != lastAddress) startupAttempt = 0;
        lastAddress = address;
        if (!(automatic && startup == StartupPhase.Failure)) ShowStartup(StartupPhase.Checking);
        try
        {
            await model.ConnectAsync(address);
            if (generation == connectGeneration && model.Connected && await RevokedAsync(address)) { ShowAccount(); return; }
            await EnterAsync(generation, openLogin, null);
        }
        catch (ArgumentException error) { if (generation == connectGeneration) ShowStartup(StartupPhase.Failure, UserError.Text(error)); }
        finally { if (generation == connectGeneration) connecting = false; }
    }
    // F9: the parent's 「ほかの端末をサインアウト」 reaches this PC through the server's key registry; a failed read here says nothing about the pass (traced, not acted on).
    private Task<bool> RevokedAsync(string address) => DeviceRegistration.SyncQuietlyAsync(address, access?.Cookies);
    // Coming back to the window: a parent's sign-out made meanwhile takes effect without a reconnect.
    private async Task CheckRevokedAsync()
    {
        if (startup == StartupPhase.Ready && model.Connected && await RevokedAsync(model.Server)) ShowAccount();
    }
    private async Task EnterAsync(int generation, bool openLogin, SetupState? known)
    {
        var setup = known; var failure = model.ConnectionError;
        if (setup is null && model.Connected && !model.NeedsLogin)
            try { setup = await new SetupApi(model.Management.Api).StatusAsync(model.ConnectionToken); }
            catch (OperationCanceledException) when (model.ConnectionToken.IsCancellationRequested) { return; }
            catch (Exception error) { failure = UserError.Text(error); }
        if (generation != connectGeneration) return;
        var route = StartupRoute.AfterConnect(model.NeedsLogin, model.Connected, setup);
        if (route != StartupPhase.Failure) startupAttempt = 0;
        switch (route)
        {
            case StartupPhase.Ready: ShowStartup(StartupPhase.Ready); await FinishEntryAsync(setup!); break;
            case StartupPhase.Onboarding: ShowStartup(StartupPhase.Onboarding, setup: setup); break;
            case StartupPhase.SignIn: ShowSignIn(openLogin && model.AuthMode == "cloudflare"); break;
            default: ShowStartup(StartupPhase.Failure, failure); if (model.ConnectionRetryable) ScheduleStartupRetry(generation); break;
        }
    }
    private void CancelStartupRetry() => StartupRetry.Send("CANCEL");
    // The failure page leaves by itself: wait the next backoff step, then connect again unless the page or the connection moved on meanwhile.
    private void ScheduleStartupRetry(int generation)
    {
        if (!AutoRetry) return;
        retryGeneration = generation;
        StartupRetry.Send("SCHEDULE");
    }
    private async Task WaitForRetryAsync(CancellationTokenSource source, int generation, int attempt)
    {
        var token = source.Token;
        try { await model.RetryDelayAsync(attempt, token); }
        catch (OperationCanceledException) { return; }
        if (token.IsCancellationRequested) return;
        StartupRetry.Send("DUE");
        if (generation != connectGeneration || startup != StartupPhase.Failure) return;
        await ConnectAsync(lastAddress ?? model.Server, true, true);
    }
    // After the server reports the first setup done: reload the lists (the guide member exists now) and enter the conversations.
    private async Task CompleteOnboardingAsync(SetupState ready)
    {
        var generation = ++connectGeneration; connecting = true;
        try { await model.ReconnectAsync(); await EnterAsync(generation, true, ready); }
        finally { if (generation == connectGeneration) connecting = false; }
    }
    private async Task FinishEntryAsync(SetupState setup)
    {
        try
        {
            if (!setup.Complete && setup.GuideBotId is { } guide && model.Entries.FirstOrDefault(entry => entry.Target == new ChatTarget(guide, false)) is { } conversation) await model.SelectAsync(conversation);
            if (notifications is not null) await notifications.InitializeAsync();
            if (notifications is not null) await RefreshUpdateNoticeAsync();
        }
        catch (OperationCanceledException) when (model.ConnectionToken.IsCancellationRequested) { }
        catch (Exception error) { model.ReportActionError(UserError.Text(error)); }
    }
    public async Task OpenNotificationAsync(string server, ChatTarget? target)
    {
        if (server != model.Server || !model.Connected) { model.ReportActionError(target is null ? AppStrings.MainWindow_xaml_OpenNotificationAsync_1 : AppStrings.MainWindow_xaml_OpenNotificationAsync_2); return; }
        if (page?.CanNavigateAway == false) { model.ReportActionError(AppStrings.MainWindow_xaml_OpenNotificationAsync_3); return; }
        if (target is null) { if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal; Show(); Activate(); ShowUpdates(); return; }
        await OpenConversationAsync(target, AppStrings.MainWindow_xaml_OpenNotificationAsync_4);
    }
    // The 相関図 window opens a member's chat through the same path as a notification (Mac AppStore.openConversation).
    public async Task OpenFromWorkGraphAsync(string botId)
    {
        if (page?.CanNavigateAway == false) { model.ReportActionError(AppStrings.MainWindow_xaml_OpenFromLatticeAsync_1); return; }
        await OpenConversationAsync(new ChatTarget(botId, false), AppStrings.MainWindow_xaml_OpenFromWorkGraphAsync_2);
    }
    private async Task OpenConversationAsync(ChatTarget target, string missing)
    {
        var entry = model.Conversations.FirstOrDefault(item => item.Target == target);
        if (entry is null) { model.ReportActionError(missing); return; }
        ShowConversation(); if (WindowState == WindowState.Minimized) WindowState = WindowState.Normal; Show(); Activate(); await model.SelectAsync(entry);
    }
    private void Inspector_Click(object sender, RoutedEventArgs e) => ToggleInspector();
    private void ToggleInspector()
    {
        inspectorVisible = !inspectorVisible;
        if (!inspectorVisible) model.ReturnToProfile();
        ProfileLayout();
    }
    // The image gallery covers the whole window (Mac fullScreenCover). Opening it again replaces the one that is open.
    private IInputElement? focusBeforeGallery;
    public ImageGallery ShowGallery(string[] paths, int initial)
    {
        if (GalleryHost.Children.Count == 0) focusBeforeGallery = Keyboard.FocusedElement;
        GalleryHost.Children.Clear();
        var gallery = new ImageGallery(model, paths, initial, CloseGallery); GalleryHost.Children.Add(gallery); GalleryHost.Visibility = Visibility.Visible; GalleryHost.Focus();
        return gallery;
    }
    public ImageGallery? Gallery => GalleryHost.Children.OfType<ImageGallery>().FirstOrDefault();
    public void CloseGallery()
    {
        GalleryHost.Children.Clear(); GalleryHost.Visibility = Visibility.Collapsed;
        var back = focusBeforeGallery; focusBeforeGallery = null; if (back is not null) Keyboard.Focus(back);
    }
    private void Window_KeyDown(object sender, KeyEventArgs e)
    {
        if (Gallery is { } gallery) { if (Keyboard.Modifiers == ModifierKeys.None && gallery.HandleKey(e.Key)) e.Handled = true; return; }
        if (CropSheet.Visibility == Visibility.Visible) { if (e.Key == Key.Escape) { CloseCropSheet(null); e.Handled = true; } return; }
        if (UpdateSheet.Visibility == Visibility.Visible)
        {
            if (e.Key != Key.Escape) return;
            e.Handled = true;
            if (sheetSave?.DismissPopup() == true || sheetSave is { CanClose: false } || UpdateSheetHost.Content is AvatarActionsView { Busy: true }) return;
            CloseUpdateSheet(); return;
        }
        if (StartupHost.Visibility == Visibility.Visible) return;
        if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.D1) { CloseWorkspace(); e.Handled = true; }
        if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.D2) { ShowSchedules(); e.Handled = true; }
        if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.D3) { ShowGoals(); e.Handled = true; }
        if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.D4) { ShowWorkGraph(); e.Handled = true; }
        if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.D5) { ShowLattice(); e.Handled = true; }
        if (Keyboard.Modifiers == ModifierKeys.Control && e.Key == Key.OemComma) { ShowSettings(); e.Handled = true; }
        if (e.Key == Key.K && Keyboard.Modifiers == ModifierKeys.Control) { SearchBox.Focus(); SearchBox.SelectAll(); e.Handled = true; }
        if (e.Key == Key.I && Keyboard.Modifiers == (ModifierKeys.Control | ModifierKeys.Shift)) { ToggleInspector(); e.Handled = true; }
    }
    private async void Composer_KeyDown(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Enter && Keyboard.Modifiers == ModifierKeys.None)
        {
            // 日本語IMEの変換確定はKey.ImeProcessedとなるため、ここでは送信しない。
            e.Handled = true;
            await model.SendAsync();
        }
    }
}
