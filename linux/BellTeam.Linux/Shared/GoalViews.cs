using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.LogicalTree;
using Avalonia.Media;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux;

// Segoe icons of the Windows pages as vector paths on the 24x24 canvas of Icons.
internal static class RequestIcons
{
    public const string Plus = "M12,5 V19 M5,12 H19";
    public const string Refresh = "M20,12 A8,8 0 1 1 17.66,6.34 M18,3 V7 H14";
    public const string Trash = "M4,7 H20 M9,7 V4.5 H15 V7 M6,7 L7,20 H17 L18,7 M10,11 V16 M14,11 V16";
    public const string Repeat = "M4,11 V9 a3,3 0 0 1 3,-3 H18 M15,3 L18,6 L15,9 M20,13 V15 a3,3 0 0 1 -3,3 H6 M9,21 L6,18 L9,15";
    public const string Clock = "M12,3 a9,9 0 1 0 0.01,0 Z M12,7 V12 L15.5,14";
    public const string List = "M9,6 H20 M9,12 H20 M9,18 H20 M4.5,6 H5.5 M4.5,12 H5.5 M4.5,18 H5.5";
}

internal static class GoalUi
{
    public static TextBlock Text(string text, double size, IBrush? foreground = null, FontWeight weight = FontWeight.Normal, Thickness? margin = null) => BellTheme.Text(text, size, foreground, weight, margin);

    // Mac ContentUnavailableView: a large symbol, a title and an optional description (and action), centred.
    public static StackPanel Unavailable(string icon, string title, string? description, Control? action = null)
    {
        var panel = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 42, 0, 20) };
        var symbol = Icons.Draw(icon, icon == Icons.Target ? 40 : 36, BellTheme.Muted, thickness: 1.4); symbol.HorizontalAlignment = HorizontalAlignment.Center; panel.Children.Add(symbol);
        var heading = Text(title, 17, BellTheme.Muted, FontWeight.SemiBold, new Thickness(0, 14, 0, 0)); heading.TextAlignment = TextAlignment.Center; panel.Children.Add(heading);
        if (description is not null) { var line = Text(description, 14, BellTheme.Muted, margin: new Thickness(0, 6, 0, 0)); line.TextAlignment = TextAlignment.Center; panel.Children.Add(line); }
        if (action is not null) panel.Children.Add(action);
        return panel;
    }

    // The 38-high round button of the page header: filled violet or white with a line.
    public static Button Round(string icon, string name, bool filled, bool chevron = false)
    {
        var ink = filled ? Brushes.White : BellTheme.Ink;
        var content = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, Spacing = 5, Children = { Icons.Draw(icon, 16, ink, thickness: 2) } };
        if (chevron) content.Children.Add(Icons.Draw(Icons.ChevronDown, 10, ink, thickness: 2.4));
        var button = new Button
        {
            Classes = { "plain" }, Height = 38, MinWidth = 38, Padding = new Thickness(chevron ? 12 : 0, 0), Margin = new Thickness(4, 0, 0, 0), Content = content, CornerRadius = new CornerRadius(19),
            Background = filled ? BellTheme.Violet : Brushes.White, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(filled ? 0 : 1), HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center
        };
        ToolTip.SetTip(button, name); AutomationProperties.SetName(button, name); return button;
    }

    // The default (bordered) button of a card: white with a line, violet text.
    public static Button ActionButton(string label, Action click, bool destructive, bool enabled)
    {
        var button = new Button { Classes = { "plain" }, Content = label, IsEnabled = enabled, Margin = new Thickness(0, 0, 10, 0), Background = Brushes.White, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1), Foreground = destructive ? BellTheme.Red : BellTheme.Violet, CornerRadius = new CornerRadius(10), Padding = new Thickness(14, 8), FontSize = 14 };
        AutomationProperties.SetName(button, label); button.Click += (_, _) => click(); return button;
    }

    // A read-only box whose text can be selected and copied (Windows SelectableBody).
    public static TextBox Selectable(string text, double size) => new() { Classes = { "bare" }, Text = text, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, FontSize = size, Foreground = BellTheme.Ink, Padding = default };

    public static void OnUi(Action action) { if (Dispatcher.UIThread.CheckAccess()) action(); else Dispatcher.UIThread.Post(action); }
}

// One goal as the Mac GoalCard draws it: the page shows name, status, objective and usage; the chat presentation shows the objective and the notes.
internal static class GoalCard
{
    // What a card is drawn from, apart from the observation time, which is rewritten in place.
    public static GoalSnapshot Shape(GoalSnapshot snapshot) => snapshot with { ObservedAt = snapshot.ObservedAt is null ? null : "" };
    public static void ShowObserved(Control root, IEnumerable<GoalSnapshot> snapshots)
    {
        foreach (var line in root.GetLogicalDescendants().OfType<TextBlock>())
            if (line.Tag is string botId && snapshots.FirstOrDefault(item => item.BotId == botId)?.ObservedText is { } observed) line.Text = observed;
    }

    // A read never overlaps a write (GoalModel), so a press that lands during a background read waits for it instead of being refused.
    public static Task ReadSettledAsync(this GoalModel goals)
    {
        if (!goals.Loading) return Task.CompletedTask;
        var done = new TaskCompletionSource();
        void Check() { if (goals.Loading) return; goals.Changed -= Check; done.TrySetResult(); }
        goals.Changed += Check;
        return done.Task;
    }
    public static async Task RunWhenReadAsync(this GoalModel goals, GoalSnapshot snapshot, string action)
    {
        await goals.ReadSettledAsync();
        await goals.RunAsync(snapshot, action);
    }

    public static Border Build(GoalSnapshot snapshot, string name, bool busy, bool chat, Action<string> onEdit, Action<string> onAction)
    {
        var stack = new StackPanel();
        void Add(Control element) { if (stack.Children.Count != 0) element.Margin = new Thickness(element.Margin.Left, element.Margin.Top + 12, element.Margin.Right, element.Margin.Bottom); stack.Children.Add(element); }
        var muted = BellTheme.Muted;
        if (!chat) Add(GoalUi.Text(name, 20, weight: FontWeight.Bold));
        if (snapshot.Availability != GoalAvailability.Available) Add(GoalUi.Text(snapshot.UnavailableMessage, 16, muted));
        else
        {
            if (!chat || snapshot.Goal is null) Add(GoalUi.Text(snapshot.StatusTitle, 15, BellTheme.Violet, FontWeight.SemiBold));
            if (snapshot.Goal is { } goal)
            {
                if (chat)
                {
                    var objective = GoalUi.Selectable(goal.Objective, 16); AutomationProperties.SetAutomationId(objective, "chat-goal-objective");
                    Add(new ScrollViewer { Content = objective, MinHeight = 22, MaxHeight = 180, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled });
                }
                else
                {
                    Add(GoalUi.Selectable(goal.Objective, 16));
                    Add(GoalUi.Text(goal.UsageText, 13, muted));
                }
                if (goal.IsPaused && goal.ReasonText is { } reason) Add(GoalUi.Text(reason, 13, muted));
            }
            if (snapshot.HistoryText is { } history) Add(GoalUi.Text(history, 13, muted));
            if (snapshot.ObservedText is { } observed) { var at = GoalUi.Text(observed, 13, muted); at.Tag = snapshot.BotId; Add(at); }
            var actions = new WrapPanel();
            void Button(string label, Action click, bool destructive = false) => actions.Children.Add(GoalUi.ActionButton(label, click, destructive, !busy));
            if (snapshot.CanCreate) Button(LinuxStrings.FeatureEditor_InitializeAsync_5, () => onEdit("create"));
            if (snapshot.CanEdit) Button(LinuxStrings.GoalViews_Build_2, () => onEdit("edit"));
            if (snapshot.CanPause) Button(LinuxStrings.GoalViews_Build_3, () => onAction("pause"));
            if (snapshot.CanResume) Button(LinuxStrings.GoalViews_Build_4, () => onAction("resume"));
            if (snapshot.CanClear)
            {
                // F20: the first press asks (what is lost), the second cancels the goal; leaving the button takes the question back.
                var clear = LinuxStrings.GoalViews_Build_5; var asking = false; Button? cancel = null;
                cancel = GoalUi.ActionButton(clear, () => { if (asking) { asking = false; cancel!.Content = clear; onAction("clear"); } else { asking = true; cancel!.Content = LinuxStrings.Confirm_GoalClear; } }, true, !busy);
                cancel.LostFocus += (_, _) => { if (asking) { asking = false; cancel.Content = clear; } };
                actions.Children.Add(cancel);
            }
            Add(actions);
            if (snapshot.Goal is null && !snapshot.HasAction) Add(GoalUi.Text(LinuxStrings.GoalViews_Build_6, 13, muted));
            if (snapshot.UnavailableActions is { Length: > 0 } unavailable) Add(GoalUi.Text(LinuxStrings.GoalViews_Build_8(string.Join(LinuxStrings.GoalViews_Build_7, unavailable)), 13, muted));
            if (!chat && snapshot.Goal is not null) Add(GoalUi.Text(snapshot.PageFootnote, 13, muted));
        }
        var card = new Border { Child = stack, Padding = new Thickness(18), CornerRadius = new CornerRadius(24), Background = new SolidColorBrush(Color.FromArgb(0xE8, 255, 255, 255)), BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1) };
        if (chat) card.BoxShadow = BoxShadows.Parse("0 7 14 0 #26000000");
        AutomationProperties.SetName(card, LinuxStrings.GoalViews_Build_9(name));
        return card;
    }
}

// The scrolling page of the main window (Windows EditorWindow.AsPage): a body of up to 850, and a lifetime that ends with the connection or when the page leaves the screen.
public abstract class ListPage : Border, IDisposable
{
    private readonly CancellationTokenSource lifetime;
    protected readonly StackPanel Body = new() { Margin = new Thickness(22, 24, 22, 30), MaxWidth = 850, HorizontalAlignment = HorizontalAlignment.Stretch };
    // The scrolling body, and whatever a page lays over it (an alert).
    protected readonly Grid Layers = new();
    protected ListPage(LinuxWorkspace workspace)
    {
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(workspace.ConnectionToken);
        Background = BellTheme.ConversationBackground;
        Layers.Children.Add(new ScrollViewer { Content = Body, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled });
        Child = Layers;
    }
    protected CancellationToken Token => lifetime.Token;
    public abstract Task InitializeAsync();
    protected virtual void Release() { }
    public void Dispose() { if (!lifetime.IsCancellationRequested) { lifetime.Cancel(); Release(); } }
    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e) { Dispose(); base.OnDetachedFromVisualTree(e); }
}

// Mac GoalsView as a main-window page: read when opened, on refresh, when the window becomes active and when the server reports an event.
public sealed class GoalsPage : ListPage
{
    private readonly LinuxWorkspace workspace;
    private readonly ISheetHost host;
    private readonly GoalModel goals;
    private (GoalPageState, bool, string?)? shownState;
    private (string, GoalBinding?)[] shownCandidates = [];
    private GoalSnapshot[] shownCards = [];
    public GoalModel Model => goals;
    public GoalsPage(LinuxWorkspace workspace, ISheetHost host) : base(workspace)
    {
        this.workspace = workspace; this.host = host; goals = new GoalModel(workspace.Goals);
        goals.Changed += OnChanged; workspace.GoalEvent += Reload;
        Render();
    }
    protected override void Release() { goals.Changed -= OnChanged; workspace.GoalEvent -= Reload; }
    private void OnChanged() => GoalUi.OnUi(Render);
    public override Task InitializeAsync() => goals.LoadListAsync(Token);
    public void Reload() { if (!Token.IsCancellationRequested) GoalUi.OnUi(() => _ = goals.LoadListAsync(Token)); }

    private string NameOf(string botId) => workspace.Bots.FirstOrDefault(bot => bot.Id == botId)?.DisplayName ?? botId;
    private void Edit(GoalSnapshot snapshot, string action)
    {
        var harness = workspace.Bots.FirstOrDefault(bot => bot.Id == snapshot.BotId)?.Harness ?? "";
        host.OpenSheet(LinuxStrings.GoalViews_Build_9(NameOf(snapshot.BotId)), new GoalEditorView(new GoalEditorModel(snapshot, action, harness), goals, host.CloseSheet));
    }
    private void Render()
    {
        // The server pushes an event for almost everything, and each read carries a new observation time. Rebuilding only when what is drawn
        // changes keeps an open menu, the clear question and a text selection alive; a background read leaves the buttons as they are.
        var state = (GoalPillText.PageState(goals), goals.Mutating, goals.ErrorText);
        var candidates = goals.CurrentSnapshots.Where(snapshot => snapshot.Availability == GoalAvailability.Available && snapshot.Goal is null && snapshot.Capabilities.Create && snapshot.FieldCapabilities.Create.Objective).ToArray();
        var configured = goals.CurrentSnapshots.Where(snapshot => snapshot.Availability == GoalAvailability.Available && snapshot.Goal is not null).ToArray();
        var candidateKeys = candidates.Select(snapshot => (snapshot.BotId, snapshot.Binding)).ToArray();
        var cards = configured.Select(GoalCard.Shape).ToArray();
        if (state == shownState && candidateKeys.SequenceEqual(shownCandidates) && cards.SequenceEqual(shownCards)) { GoalCard.ShowObserved(Body, configured); return; }
        shownState = state; shownCandidates = candidateKeys; shownCards = cards;
        Body.Children.Clear();
        var header = new DockPanel { Margin = new Thickness(0, 0, 0, 18) };
        var tools = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Top, Margin = new Thickness(0, 2, 0, 0) };
        var refresh = GoalUi.Round(RequestIcons.Refresh, LinuxStrings.GoalViews_Render_1, filled: true); refresh.IsEnabled = !goals.Mutating; refresh.Click += (_, _) => _ = goals.LoadListAsync(Token);
        tools.Children.Add(refresh);
        if (candidates.Length != 0)
        {
            var add = GoalUi.Round(RequestIcons.Plus, LinuxStrings.GoalViews_Render_2, filled: false, chevron: candidates.Length > 1); add.IsEnabled = !goals.Mutating && !goals.NeedsRefresh;
            add.Click += (_, _) =>
            {
                if (candidates.Length == 1) { Edit(candidates[0], "create"); return; }
                var menu = new MenuFlyout { Placement = PlacementMode.Bottom };
                foreach (var candidate in candidates) { var item = new MenuItem { Header = NameOf(candidate.BotId) }; item.Click += (_, _) => Edit(candidate, "create"); menu.Items.Add(item); }
                menu.ShowAt(add);
            };
            tools.Children.Add(add);
        }
        DockPanel.SetDock(tools, Dock.Right); header.Children.Add(tools);
        var title = new StackPanel(); title.Children.Add(new TextBlock { Text = LinuxStrings.GoalViews_Render_3, FontSize = 34, FontWeight = FontWeight.Bold }); title.Children.Add(GoalUi.Text(LinuxStrings.GoalViews_Render_4, 14, BellTheme.Muted, margin: new Thickness(0, 14, 0, 0)));
        header.Children.Add(title); Body.Children.Add(header);
        if (goals.ErrorText is { } error) Body.Children.Add(GoalUi.Text(error, 13, BellTheme.Red, margin: new Thickness(0, 0, 0, 18)));
        if (goals.Loading && !goals.Loaded) Body.Children.Add(new Spinner(BellTheme.Muted, 20) { Margin = new Thickness(0, 75, 0, 0), HorizontalAlignment = HorizontalAlignment.Center });
        else if (!goals.Loaded) Body.Children.Add(GoalUi.Unavailable(Icons.Warning, LinuxStrings.GoalViews_Render_5, LinuxStrings.GoalViews_Render_6));
        else if (goals.NeedsRefresh) Body.Children.Add(GoalUi.Unavailable(Icons.Warning, LinuxStrings.GoalViews_Render_7, LinuxStrings.GoalViews_Render_8));
        else
        {
            if (configured.Length == 0) Body.Children.Add(GoalUi.Unavailable(Icons.Target, LinuxStrings.GoalViews_Render_9, null));
            foreach (var snapshot in configured)
            {
                var card = GoalCard.Build(snapshot, NameOf(snapshot.BotId), goals.Mutating, chat: false, action => Edit(snapshot, action), action => _ = goals.RunWhenReadAsync(snapshot, action));
                card.Margin = new Thickness(0, 0, 0, 18); Body.Children.Add(card);
            }
        }
    }
}

// Mac ChatGoalBar: a capsule above the composer of a member conversation; a click opens the card with 状態を更新.
public sealed class GoalPill : StackPanel
{
    private LinuxWorkspace? workspace;
    private ISheetHost? host;
    private GoalModel? goals;
    private CancellationTokenSource? lifetime;
    private string? botId, harness;
    private bool expanded;
    private (GoalPageState, bool, bool, string?, GoalSnapshot?)? shown;
    public string? BotId => botId;
    public GoalModel? Model => goals;
    public Task LoadTask { get; private set; } = Task.CompletedTask;
    public GoalPill() { HorizontalAlignment = HorizontalAlignment.Stretch; IsVisible = false; Margin = new Thickness(0, 6, 0, 0); }

    // A member conversation shows the pill; a room (null) hides it and drops the read.
    public void Attach(LinuxWorkspace owner, string? member, ISheetHost sheetHost)
    {
        if (member == botId && ReferenceEquals(owner, workspace) && (member is null || goals is not null)) return;
        Detach();
        if (member is null) return;
        workspace = owner; host = sheetHost; botId = member; expanded = false;
        harness = owner.Bots.FirstOrDefault(bot => bot.Id == member)?.Harness ?? "";
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(owner.ConnectionToken);
        goals = new GoalModel(owner.Goals); goals.Changed += OnChanged; owner.GoalEvent += Reload;
        IsVisible = true; Render(); LoadTask = LoadAsync();
    }
    public void Detach()
    {
        if (goals is not null) goals.Changed -= OnChanged;
        if (workspace is not null) workspace.GoalEvent -= Reload;
        lifetime?.Cancel(); lifetime?.Dispose(); lifetime = null; goals = null; workspace = null; botId = null; shown = null;
        Children.Clear(); IsVisible = false;
    }
    private void OnChanged() => GoalUi.OnUi(Render);
    public Task LoadAsync() => goals is null || botId is null || lifetime is null ? Task.CompletedTask : goals.LoadDetailAsync(botId, lifetime.Token);
    public void Reload() => GoalUi.OnUi(() => LoadTask = LoadAsync());
    public void SetExpanded(bool value) { expanded = value; shown = null; Render(); }

    public static string Title(GoalModel goals, string botId)
    {
        if (goals.NeedsRefresh) return LinuxStrings.GoalViews_Title_1;
        if (!goals.Loaded) return goals.ErrorText is null ? LinuxStrings.GoalViews_Title_2 : LinuxStrings.GoalViews_Title_1;
        return goals.CurrentSnapshot(botId) is not { } snapshot ? LinuxStrings.GoalViews_Title_1 : snapshot.Availability switch
        {
            GoalAvailability.Unsupported => LinuxStrings.GoalViews_Title_5, GoalAvailability.Unavailable => snapshot.IsIdle ? LinuxStrings.GoalViews_Title_6 : LinuxStrings.GoalViews_Title_1, _ => snapshot.StatusTitle
        };
    }

    private void Render()
    {
        if (goals is null || botId is null) return;
        var snapshot = goals.CurrentSnapshot(botId);
        var key = (GoalPillText.PageState(goals), goals.NeedsRefresh, goals.Mutating, goals.ErrorText, snapshot is null ? null : GoalCard.Shape(snapshot));
        if (shown is { } last && last.Equals(key)) { if (snapshot is not null) GoalCard.ShowObserved(this, [snapshot]); return; }
        shown = key; Children.Clear();
        var name = workspace?.Bots.FirstOrDefault(bot => bot.Id == botId)?.DisplayName ?? botId;
        if (expanded)
        {
            var details = new StackPanel { MaxWidth = 520, Margin = new Thickness(16, 0, 16, 8) };
            if (goals.ErrorText is { } error) details.Children.Add(GoalUi.Text(error, 13, BellTheme.Red, margin: new Thickness(0, 0, 0, 8)));
            if (snapshot is not null)
                details.Children.Add(GoalCard.Build(snapshot, name, goals.Mutating || goals.NeedsRefresh, chat: true, action => Edit(snapshot, action), action => _ = goals.RunWhenReadAsync(snapshot, action)));
            else
            {
                var note = new Border { Padding = new Thickness(18), CornerRadius = new CornerRadius(24), Background = new SolidColorBrush(Color.FromArgb(0xE8, 255, 255, 255)), BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1) };
                note.Child = GoalUi.Text(goals.NeedsRefresh ? LinuxStrings.GoalViews_Render_10 : LinuxStrings.GoalViews_Render_11, 13);
                details.Children.Add(note);
            }
            var update = FormKit.LinkButton(LinuxStrings.GoalViews_Render_12, Reload, enabled: !goals.Mutating); update.HorizontalAlignment = HorizontalAlignment.Center; update.Margin = new Thickness(0, 6, 0, 0);
            details.Children.Add(update); Children.Add(details);
        }
        // An unset goal is a small quiet chip that keeps its tap target; a set goal is the full capsule.
        var unset = snapshot is { Goal: null };
        var ink = unset ? BellTheme.Muted : BellTheme.Ink; var size = unset ? 11 : 13;
        var label = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto") };
        var icon = Icons.Draw(Icons.Target, unset ? 11 : 14, ink, thickness: 2); icon.Margin = new Thickness(0, 0, unset ? 5 : 7, 0); label.Children.Add(icon);
        var title = new TextBlock { Text = Title(goals, botId), FontSize = size, FontWeight = unset ? FontWeight.Normal : FontWeight.SemiBold, Foreground = ink, TextTrimming = TextTrimming.CharacterEllipsis };
        Grid.SetColumn(title, 1); label.Children.Add(title);
        if (snapshot is { Availability: GoalAvailability.Available, Goal: not null } && snapshot.PillElapsed is { } elapsed)
        {
            var time = new TextBlock { Text = elapsed, FontSize = 13, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Ink, Margin = new Thickness(7, 0, 0, 0) };
            Grid.SetColumn(time, 2); label.Children.Add(time);
        }
        var capsule = new Border { Child = label, CornerRadius = new CornerRadius(99), Padding = unset ? new Thickness(9, 3) : new Thickness(12, 6), Background = new SolidColorBrush(Color.FromArgb(0xE0, 0xF6, 0xF6, 0xF9)), BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1) };
        var pill = new Button { Classes = { "plain" }, Content = capsule, HorizontalAlignment = HorizontalAlignment.Left, Padding = default, Margin = default, BorderThickness = default, Background = Brushes.Transparent, CornerRadius = new CornerRadius(99) };
        AutomationProperties.SetAutomationId(pill, "chat-goal-pill"); AutomationProperties.SetName(pill, Title(goals, botId));
        pill.Click += (_, _) => { expanded = !expanded; shown = null; Render(); };
        Children.Add(pill);
    }
    private GoalEditorView? Edit(GoalSnapshot snapshot, string action)
    {
        if (host is null || goals is null || botId is null) return null;
        var name = workspace?.Bots.FirstOrDefault(bot => bot.Id == botId)?.DisplayName ?? botId;
        var view = new GoalEditorView(new GoalEditorModel(snapshot, action, harness ?? ""), goals, host.CloseSheet);
        host.OpenSheet(LinuxStrings.GoalViews_Build_9(name), view); return view;
    }
}

// Mac GoalEditor: the sheet content. 保存 lives in the sheet header (ISheetSave).
public sealed class GoalEditorView : ScrollViewer, ISheetSave
{
    private readonly GoalEditorModel editor;
    private readonly GoalModel goals;
    private readonly Action close;
    private readonly TextBox objective = Boxed(new TextBox()), budget = Boxed(new TextBox());
    private readonly TextBlock count = new(), codexNote, staleNote, errorText;
    private readonly StackPanel choice = new(), objectiveSection = new(), budgetSection = new();
    private readonly Border objectiveSegment = new(), budgetSegment = new();
    private bool saving;
    public bool CanSave { get; private set; }
    public event Action? CanSaveChanged;
    public GoalEditorModel Editor => editor;
    public string ErrorText => errorText.Text ?? "";

    private static TextBox Boxed(TextBox box) { box.Background = Brushes.White; box.BorderBrush = BellTheme.Line; box.BorderThickness = new Thickness(1); box.CornerRadius = new CornerRadius(10); box.Padding = new Thickness(12, 10); box.FontSize = 16; return box; }

    public GoalEditorView(GoalEditorModel editor, GoalModel goals, Action close)
    {
        this.editor = editor; this.goals = goals; this.close = close;
        var muted = BellTheme.Muted;
        VerticalScrollBarVisibility = ScrollBarVisibility.Auto; HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled; Background = BellTheme.ConversationBackground;
        var form = new StackPanel { Margin = new Thickness(20, 8, 20, 24), MaxWidth = 720 };
        // 変更する項目: a segmented control, shown only when the CLI takes one field at a time.
        choice.Children.Add(Header(LinuxStrings.GoalViews_GoalEditorView_1));
        var segments = new UniformGrid { Rows = 1, Margin = new Thickness(0, 0, 0, 8) };
        var segmentFrame = new Border { Child = segments, Background = new SolidColorBrush(Color.FromRgb(0xE3, 0xE3, 0xE8)), CornerRadius = new CornerRadius(9), Padding = new Thickness(2) };
        segments.Children.Add(Segment(LinuxStrings.GoalViews_GoalEditorView_2, GoalEditField.Objective, objectiveSegment)); segments.Children.Add(Segment(LinuxStrings.GoalViews_GoalEditorView_3, GoalEditField.Budget, budgetSegment));
        choice.Children.Add(segmentFrame);
        choice.Children.Add(GoalUi.Text(LinuxStrings.GoalViews_GoalEditorView_4, 13, muted, margin: new Thickness(4, 0, 0, 0)));
        form.Children.Add(choice);
        objectiveSection.Children.Add(Header(LinuxStrings.GoalViews_GoalEditorView_2));
        objective.Text = editor.Objective; objective.AcceptsReturn = true; objective.TextWrapping = TextWrapping.Wrap; objective.MinHeight = 120; objective.VerticalContentAlignment = VerticalAlignment.Top;
        ScrollViewer.SetVerticalScrollBarVisibility(objective, ScrollBarVisibility.Auto);
        AutomationProperties.SetAutomationId(objective, "goal-objective-input"); AutomationProperties.SetName(objective, LinuxStrings.GoalViews_GoalEditorView_2);
        objective.OnText(() => { editor.Objective = objective.Text ?? ""; Update(); });
        objectiveSection.Children.Add(objective);
        count.FontSize = 13; count.Foreground = muted; count.Margin = new Thickness(4, 6, 0, 0); objectiveSection.Children.Add(count);
        form.Children.Add(objectiveSection);
        budgetSection.Children.Add(Header(LinuxStrings.GoalViews_GoalEditorView_7));
        budget.Text = editor.Budget; budget.PlaceholderText = LinuxStrings.GoalViews_GoalEditorView_8; budget.PlaceholderForeground = muted;
        AutomationProperties.SetAutomationId(budget, "goal-budget-input"); AutomationProperties.SetName(budget, LinuxStrings.GoalViews_GoalEditorView_7);
        budget.OnText(() => { editor.Budget = budget.Text ?? ""; editor.BudgetChanged = true; Update(); });
        budgetSection.Children.Add(budget);
        if (editor.Action == "edit") budgetSection.Children.Add(GoalUi.Text(LinuxStrings.GoalViews_GoalEditorView_10, 13, muted, margin: new Thickness(4, 6, 0, 0)));
        form.Children.Add(budgetSection);
        codexNote = GoalUi.Text(LinuxStrings.GoalViews_GoalEditorView_11, 13, muted, margin: new Thickness(4, 14, 0, 0));
        staleNote = GoalUi.Text(LinuxStrings.GoalViews_GoalEditorView_12, 13, BellTheme.Red, margin: new Thickness(4, 14, 0, 0));
        errorText = GoalUi.Text("", 16, BellTheme.Red, margin: new Thickness(4, 14, 0, 0));
        form.Children.Add(codexNote); form.Children.Add(staleNote); form.Children.Add(errorText);
        Content = form;
        Update();
    }
    protected override Type StyleKeyOverride => typeof(ScrollViewer);
    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e) { base.OnAttachedToVisualTree(e); goals.Changed += OnChanged; Update(); }
    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e) { goals.Changed -= OnChanged; base.OnDetachedFromVisualTree(e); }
    private void OnChanged() => GoalUi.OnUi(Update);
    private static TextBlock Header(string text) => GoalUi.Text(text, 13, BellTheme.Muted, FontWeight.SemiBold, new Thickness(4, 16, 0, 6));
    private Border Segment(string label, GoalEditField field, Border frame)
    {
        frame.Child = new TextBlock { Text = label, FontSize = 14, FontWeight = FontWeight.Medium, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        frame.CornerRadius = new CornerRadius(7); frame.Padding = new Thickness(10, 6); frame.Cursor = new Cursor(StandardCursorType.Hand);
        frame.PointerReleased += (_, _) => { editor.Field = field; errorText.Text = ""; Update(); };
        AutomationProperties.SetName(frame, label); AutomationProperties.SetAutomationId(frame, "goal-edit-field");
        return frame;
    }

    // The live snapshot decides which fields exist and whether 保存 is on; the editor keeps what was typed.
    private void Update()
    {
        var current = goals.Snapshots.FirstOrDefault(item => item.BotId == editor.BotId);
        choice.IsVisible = editor.SeparateChoice(current);
        objectiveSegment.Background = editor.Field == GoalEditField.Objective ? Brushes.White : Brushes.Transparent; budgetSegment.Background = editor.Field == GoalEditField.Budget ? Brushes.White : Brushes.Transparent;
        objectiveSection.IsVisible = editor.EditsObjective(current);
        budgetSection.IsVisible = editor.EditsBudget(current);
        count.Text = editor.CountText;
        codexNote.IsVisible = editor.CodexResetNote(current);
        staleNote.IsVisible = editor.BindingChanged(current);
        errorText.IsVisible = (errorText.Text ?? "").Length != 0;
        var can = editor.CanSave(current, saving, refreshing: false);
        if (can != CanSave) { CanSave = can; CanSaveChanged?.Invoke(); }
    }

    public async Task SaveAsync()
    {
        var current = goals.Snapshots.FirstOrDefault(item => item.BotId == editor.BotId);
        if (!editor.CanSave(current, saving, refreshing: false)) return;
        var (objectiveText, tokenBudget, error) = editor.Prepare(current);
        if (error is not null) { errorText.Text = error; Update(); return; }
        saving = true; Update();
        try { await goals.ReadSettledAsync(); await goals.ChangeAsync(editor.Selection, editor.Action, objectiveText, tokenBudget); close(); return; }
        catch (BellApiException login) when (login.RequiresLogin) { }
        catch (Exception failure) { errorText.Text = failure.Message; }
        finally { saving = false; Update(); }
    }
}
