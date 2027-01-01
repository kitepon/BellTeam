using System.ComponentModel;
using System.Net;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using BellTeam.Core;

namespace BellTeam.App;

// Small controls of the inspector and its image sheet, in the Mac look (plain tap targets, bordered and prominent buttons).
internal static class InspectorUi
{
    public static readonly Brush Ink = Frozen(0x21, 0x29, 0x3D), Muted = Frozen(0x5F, 0x64, 0x79), Mint = Frozen(0x0A, 0x73, 0x61), Red = Frozen(0xB9, 0x1C, 0x1C), Violet = Frozen(0x61, 0x47, 0xD4);
    private static Brush Frozen(byte r, byte g, byte b) { var brush = new SolidColorBrush(Color.FromRgb(r, g, b)); brush.Freeze(); return brush; }
    private static ControlTemplate Template(double radius)
    {
        var chrome = new FrameworkElementFactory(typeof(Border)) { Name = "Chrome" };
        chrome.SetValue(Border.CornerRadiusProperty, new CornerRadius(radius));
        chrome.SetValue(Border.BackgroundProperty, new TemplateBindingExtension(Control.BackgroundProperty));
        chrome.SetValue(Border.PaddingProperty, new TemplateBindingExtension(Control.PaddingProperty));
        var content = new FrameworkElementFactory(typeof(ContentPresenter)); content.SetValue(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Center); content.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
        chrome.AppendChild(content);
        var template = new ControlTemplate(typeof(Button)) { VisualTree = chrome };
        template.Triggers.Add(new Trigger { Property = UIElement.IsEnabledProperty, Value = false, Setters = { new Setter(UIElement.OpacityProperty, 0.45, "Chrome") } });
        return template;
    }
    // Built per use: a template is owned by the thread that first touched it, so a shared static fails for a second UI thread (tests).
    private static ControlTemplate PlainTemplate()
    {
        var content = new FrameworkElementFactory(typeof(ContentPresenter));
        return new ControlTemplate(typeof(Button)) { VisualTree = content };
    }
    // A tap target with no chrome (Mac .buttonStyle(.plain)).
    public static Button Plain(UIElement content, string name) { if (content is Panel panel) panel.Background ??= Brushes.Transparent; var button = new Button { Content = content, Template = PlainTemplate(), Padding = new Thickness(0), Background = Brushes.Transparent, HorizontalContentAlignment = HorizontalAlignment.Stretch, Cursor = System.Windows.Input.Cursors.Hand }; System.Windows.Automation.AutomationProperties.SetName(button, name); return button; }
    private static UIElement Label(string text, string? glyph, Brush foreground, double size)
    {
        var line = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center };
        if (glyph is not null) line.Children.Add(new TextBlock { Text = glyph, FontFamily = new FontFamily("Segoe Fluent Icons, Segoe MDL2 Assets"), FontSize = size, Foreground = foreground, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 6, 0) });
        line.Children.Add(new TextBlock { Text = text, FontSize = size, Foreground = foreground, VerticalAlignment = VerticalAlignment.Center });
        return line;
    }
    // Mac .buttonStyle(.bordered): a light tint with coloured text.
    public static Button Bordered(string text, string? glyph = null, bool wide = false, bool destructive = false, double size = 13)
    {
        var tint = destructive ? Color.FromArgb(0x1F, 255, 59, 48) : Color.FromArgb(0x1F, 0x61, 0x47, 0xD4);
        var button = new Button { Content = Label(text, glyph, destructive ? Red : Violet, size), Template = Template(7), Background = new SolidColorBrush(tint), Padding = wide ? new Thickness(12, 7, 12, 7) : new Thickness(12, 5, 12, 5), HorizontalAlignment = wide ? HorizontalAlignment.Stretch : HorizontalAlignment.Left, Cursor = System.Windows.Input.Cursors.Hand };
        System.Windows.Automation.AutomationProperties.SetName(button, text); return button;
    }
    // Mac .buttonStyle(.borderedProminent).
    public static Button Prominent(string text, string? glyph = null, double size = 14)
    {
        var button = new Button { Content = Label(text, glyph, Brushes.White, size), Template = Template(7), Background = Violet, Padding = new Thickness(16, 7, 16, 7), HorizontalAlignment = HorizontalAlignment.Stretch, Cursor = System.Windows.Input.Cursors.Hand };
        System.Windows.Automation.AutomationProperties.SetName(button, text); return button;
    }
    // Changes the text of a button made by Bordered (its label is the last child of the content panel).
    public static void Relabel(Button button, string text) { ((TextBlock)((Panel)button.Content).Children[^1]).Text = text; System.Windows.Automation.AutomationProperties.SetName(button, text); }
    public static TextBlock Note(string text, Brush color) => new() { Text = text, FontSize = 13, Foreground = color, TextWrapping = TextWrapping.Wrap };
    public static UIElement Progress(string text)
    {
        var line = new StackPanel { Orientation = Orientation.Horizontal };
        line.Children.Add(new Spinner { Width = 16, Height = 16, Stroke = Muted, Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center });
        line.Children.Add(new TextBlock { Text = text, FontSize = 13, Foreground = Muted, VerticalAlignment = VerticalAlignment.Center });
        return line;
    }
}

// A cell as tall as it is wide (the Mac hero image: aspectRatio(1, .fit)).
internal sealed class SquareGrid : Grid
{
    protected override Size MeasureOverride(Size available) { var side = double.IsInfinity(available.Width) ? 320 : available.Width; base.MeasureOverride(new Size(side, side)); return new Size(side, side); }
    protected override Size ArrangeOverride(Size finalSize) { base.ArrangeOverride(new Size(finalSize.Width, finalSize.Width)); return new Size(finalSize.Width, finalSize.Width); }
}

// Mac DesktopInspector: BotProfileHero, 「AIと操作」, 「プロフィール」 and the edit button for a member; the room's work, members and edit button for a room.
public sealed class ProfileView : StackPanel
{
    public static readonly DependencyProperty WorkspaceProperty = DependencyProperty.Register(nameof(Workspace), typeof(Workspace), typeof(ProfileView), new PropertyMetadata(null, Changed));
    public Workspace? Workspace { get => (Workspace?)GetValue(WorkspaceProperty); set => SetValue(WorkspaceProperty, value); }
    // Where the image sheet and the editors open; unset in tests that only read the content.
    public IInspectorHost? Host { get; set; }
    // The large hero image has been looked up (the render waits for it).
    public Task LoadTask { get; private set; } = Task.CompletedTask;
    private string? rendered;
    private int epoch;
    private bool largeError;
    private StackPanel? status;
    private AvatarImageSession? session;
    private (string Id, string Small, string? Large)? versions;
    public ProfileView() { Margin = new Thickness(23); MemberAccent.Watch(this, Render); }
    private static void Changed(DependencyObject target, DependencyPropertyChangedEventArgs args)
    {
        var view = (ProfileView)target;
        if (args.OldValue is Workspace old) old.PropertyChanged -= view.Updated;
        if (args.NewValue is Workspace next) next.PropertyChanged += view.Updated;
        view.Render();
    }
    private void Updated(object? sender, PropertyChangedEventArgs args) { if (args.PropertyName is nameof(BellTeam.App.Workspace.Selected) or nameof(BellTeam.App.Workspace.Profile)) Render(); }

    private static string Key(Workspace workspace, ConversationEntry entry)
    {
        var parts = new List<string?> { entry.Target.ToString(), entry.Origin };
        if (entry.Bot is { } bot) parts.AddRange([bot.Name, bot.DisplayName, bot.Online.ToString(), bot.Harness, bot.Model, bot.ReasoningEffort, bot.Color, MemberAccent.Of(bot.Id, bot.Color).ToString(), bot.AvatarVersion, bot.AvatarLargeVersion, bot.Position, bot.ProfileLoaded.ToString(), bot.ProfileText, bot.Personality, bot.SpeechStyle, bot.Role, bot.Account?.Harness, bot.Account?.Slot]);
        if (entry.Room is { } room) { parts.AddRange([room.Name, room.Purpose, room.AvatarVersion]); foreach (var id in room.MemberIds) { var member = workspace.MemberEntry(id); parts.AddRange([id, member?.Name, member?.Bot?.AvatarVersion, member?.Bot?.Color, MemberAccent.Of(id, member?.Bot?.Color).ToString()]); } }
        return string.Join('\u0001', parts);
    }

    private void Render()
    {
        if (Workspace is not { } workspace) return;
        var entry = workspace.Selected;
        var key = entry is null ? "" : Key(workspace, entry);
        if (rendered == key) return;
        var previousBot = versions?.Id;
        rendered = key; Children.Clear(); status = null; epoch++; largeError = false; LoadTask = Task.CompletedTask;
        if (session is not null) session.Changed -= SessionChanged;
        session = null;
        if (entry is null) { versions = null; Children.Add(new TextBlock { Text = AppStrings.ProfileView_Render_1, FontSize = 16, Foreground = InspectorUi.Muted, TextWrapping = TextWrapping.Wrap }); return; }
        if (entry.Bot is { } bot)
        {
            session = workspace.ImageSession(bot.Id); session.Changed += SessionChanged;
            // A newer image in the roster answers an earlier "saved, but the display did not update".
            if (versions is { } before && before.Id == bot.Id) { if (before.Small != bot.AvatarVersion) session.VersionChanged(AvatarVariant.Small); if (before.Large != bot.AvatarLargeVersion) session.VersionChanged(AvatarVariant.Large); }
            versions = (bot.Id, bot.AvatarVersion, bot.AvatarLargeVersion);
            AddBlock(Hero(workspace, entry, bot));
            AddBlock(Divider());
            AddBlock(AiCard(workspace, entry, bot));
            // F71: the cards wait for the texts, so an unread text never shows as blank.
            if (bot.ProfileLoaded)
            {
                AddBlock(Heading(AppStrings.MemberEditors_Build_18));
                // Mac BotProfileDetails: one tinted card per section, in this order; the position is in the hero.
                var details = new StackPanel();
                foreach (var (title, glyph, tint, value) in new[] { (AppStrings.MemberEditors_Build_17, "\uE821", Color.FromRgb(0x00, 0x7A, 0xFF), bot.Role), (AppStrings.MemberEditors_Build_15, "\uEB51", Color.FromRgb(0xFF, 0x2D, 0x55), bot.Personality), (AppStrings.MemberEditors_Build_16, "\uE8BD", Color.FromRgb(0x30, 0xB0, 0xC7), bot.SpeechStyle), (AppStrings.MemberEditors_Build_14, "\uE77B", Color.FromRgb(0xFF, 0x95, 0x00), bot.ProfileText) })
                { var card = DetailCard(title, glyph, tint, value); card.Margin = new Thickness(0, details.Children.Count != 0 ? 12 : 0, 0, 0); details.Children.Add(card); }
                AddBlock(details);
            }
        }
        else if (entry.Room is { } room)
        {
            versions = null;
            var header = new StackPanel { HorizontalAlignment = HorizontalAlignment.Stretch, Margin = new Thickness(0, 12, 0, 12) };
            header.Children.Add(new AvatarTile { Entry = entry, Workspace = workspace, Width = 76, Height = 76, HorizontalAlignment = HorizontalAlignment.Center });
            header.Children.Add(new TextBlock { Text = entry.Name, FontSize = 20, FontWeight = FontWeights.Bold, Foreground = InspectorUi.Ink, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center, Margin = new Thickness(0, 13, 0, 0) });
            AddBlock(header, first: true);
            AddBlock(Divider());
            AddBlock(Heading(AppStrings.MemberEditors_Build_21));
            AddBlock(Body(room.Purpose.Length == 0 ? AppStrings.FeatureEditor_InitializeAsync_7 : room.Purpose, InspectorUi.Ink, AppStrings.MemberEditors_Build_21));
            AddBlock(Heading(AppStrings.MemberEditors_Build_24));
            foreach (var id in room.MemberIds)
            {
                if (workspace.MemberEntry(id) is not { } member) continue;
                var row = new Grid(); row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); row.ColumnDefinitions.Add(new ColumnDefinition()); row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                row.Children.Add(new AvatarTile { Entry = member, Workspace = workspace, Width = 34, Height = 34, VerticalAlignment = VerticalAlignment.Center });
                // Mac: the name and the position on two lines (member.Name is the display name, so the name comes from the Bot).
                var names = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(10, 0, 8, 0) };
                names.Children.Add(new TextBlock { Text = member.Bot?.Name ?? member.Name, FontSize = 16, FontWeight = FontWeights.SemiBold, Foreground = InspectorUi.Ink, TextTrimming = TextTrimming.CharacterEllipsis });
                if (member.Bot is { Position.Length: > 0 } positioned) names.Children.Add(new TextBlock { Text = positioned.Position, FontSize = 13, Foreground = InspectorUi.Muted, TextTrimming = TextTrimming.CharacterEllipsis, Margin = new Thickness(0, 1, 0, 0) });
                Grid.SetColumn(names, 1); row.Children.Add(names);
                var chevron = SettingsUi.Glyph("\uE76C", 12, InspectorUi.Muted); Grid.SetColumn(chevron, 2); row.Children.Add(chevron);
                var button = InspectorUi.Plain(row, member.Name); button.Margin = new Thickness(0, Children[^1] is TextBlock ? 14 : 12, 0, 0); button.Click += async (_, _) => await workspace.SelectAsync(member); Children.Add(button);
            }
        }
        AddBlock(EditButton(workspace, entry));
        if (entry.Bot is not null) { RenderStatus(); LoadTask = LoadLargeAsync(workspace, entry, epoch); }
    }
    private void AddBlock(UIElement element, bool first = false) { if (element is FrameworkElement item) item.Margin = new Thickness(item.Margin.Left, Children.Count == 0 || first ? item.Margin.Top : item.Margin.Top + 22, item.Margin.Right, item.Margin.Bottom); Children.Add(element); }
    private static Border Divider() => new() { Height = 1, Background = new SolidColorBrush(Color.FromRgb(229, 227, 240)) };
    private static TextBlock Heading(string text) => new() { Text = text, FontSize = 14, FontWeight = FontWeights.Bold, Foreground = InspectorUi.Muted };

    private UIElement Hero(Workspace workspace, ConversationEntry entry, Bot bot)
    {
        var hero = new StackPanel();
        var accent = MemberAccent.Of(bot.Id, bot.Color);
        var area = new SquareGrid();
        var large = new Border { CornerRadius = new CornerRadius(20), Background = new LinearGradientBrush(Color.FromArgb(190, accent.R, accent.G, accent.B), accent, 45) };
        largeImage = large;
        var largeButton = InspectorUi.Plain(large, AppStrings.ProfileView_Hero_1); largeButton.Click += (_, _) => OpenActions(AvatarVariant.Large);
        System.Windows.Automation.AutomationProperties.SetAutomationId(largeButton, "profile-large-avatar"); area.Children.Add(largeButton);
        var small = new AvatarTile { Entry = entry, Workspace = workspace, Width = 84, Height = 84, BorderBrush = Brushes.White, BorderThickness = new Thickness(3) };
        var smallButton = InspectorUi.Plain(small, AppStrings.ProfileView_Hero_2); smallButton.HorizontalAlignment = HorizontalAlignment.Left; smallButton.VerticalAlignment = VerticalAlignment.Bottom; smallButton.Margin = new Thickness(14); smallButton.Effect = new System.Windows.Media.Effects.DropShadowEffect { Color = Colors.Black, Opacity = .25, BlurRadius = 8, ShadowDepth = 3, Direction = 270 }; smallButton.Click += (_, _) => OpenActions(AvatarVariant.Small);
        System.Windows.Automation.AutomationProperties.SetAutomationId(smallButton, "profile-small-avatar"); area.Children.Add(smallButton);
        heroButtons = [largeButton, smallButton];
        hero.Children.Add(area);
        status = new StackPanel(); hero.Children.Add(status);
        // DisplayName is name + position; the hero shows them on two lines, then the presence pill.
        hero.Children.Add(new TextBlock { Text = bot.Name, FontSize = 20, FontWeight = FontWeights.Bold, Foreground = InspectorUi.Ink, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 10, 0, 0) });
        if (bot.JobTitle is { } jobTitle) hero.Children.Add(new TextBlock { Text = jobTitle.Name, FontSize = 14, Foreground = InspectorUi.Muted, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 0) });
        if (bot.Position.Length != 0) hero.Children.Add(new TextBlock { Text = bot.Position, FontSize = 14, Foreground = InspectorUi.Muted, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 4, 0, 0) });
        var presence = SettingsUi.Badge(bot.Online ? AppStrings.ProfileView_Hero_3 : AppStrings.ProfileView_Hero_4, bot.Online ? SettingsTone.Green : SettingsTone.Gray, "\uEA3B"); presence.HorizontalAlignment = HorizontalAlignment.Left; presence.Margin = new Thickness(0, 10, 0, 0);
        hero.Children.Add(presence);
        return hero;
    }
    private Border? largeImage;
    private Button[] heroButtons = [];

    // The messages under the hero image (Mac BotProfileHero): the large-image failure, saving, the last result, and per image the error and the kept selection.
    private void SessionChanged() => RenderStatus();
    private void RenderStatus()
    {
        if (status is null || session is null || Workspace?.Selected?.Bot is not { } bot) return;
        status.Children.Clear();
        void Add(UIElement element) { if (element is FrameworkElement item) item.Margin = new Thickness(0, 10, 0, 0); status.Children.Add(element); }
        if (largeError) Add(InspectorUi.Note(AppStrings.ProfileView_RenderStatus_1, InspectorUi.Red));
        if (session.Saving) Add(InspectorUi.Progress(AppStrings.ProfileView_RenderStatus_2));
        if (session.Message is { } message) Add(InspectorUi.Note(message, InspectorUi.Mint));
        foreach (var variant in new[] { AvatarVariant.Small, AvatarVariant.Large })
        {
            if (session.Error(variant) is { } error) Add(InspectorUi.Note(BotProfileText.Failed(variant, error), InspectorUi.Red));
            if (session.Pending(variant) is null) continue;
            var line = new StackPanel { Orientation = Orientation.Horizontal, IsEnabled = !session.Saving };
            var confirm = InspectorUi.Bordered(AppStrings.ProfileView_RenderStatus_3(variant.Label())); confirm.Margin = new Thickness(0, 0, 8, 0);
            confirm.Click += async (_, _) => { if (Workspace is { } workspace) await session.ConfirmAsync(workspace.Management, bot.Id, variant, kind => workspace.AvatarVersion(bot.Id, kind), workspace.RefreshForImageAsync, workspace.ConnectionToken); };
            var discard = InspectorUi.Bordered(AppStrings.ProfileView_RenderStatus_4(variant.Label()), destructive: true); discard.Click += (_, _) => session.Discard(variant);
            line.Children.Add(confirm); line.Children.Add(discard); Add(line);
        }
        foreach (var button in heroButtons) button.IsEnabled = !session.Saving;
    }

    private async Task LoadLargeAsync(Workspace workspace, ConversationEntry entry, int generation)
    {
        var bot = entry.Bot!;
        var url = bot.UsesSmallImage ? entry.AvatarUrl : entry.LargeAvatarUrl;
        if (url is null || largeImage is not { } target) return;
        try
        {
            var image = await workspace.AvatarAsync(url);
            if (generation == epoch) target.Background = new ImageBrush(image) { Stretch = Stretch.UniformToFill };
        }
        // A missing image is the plain gradient, not a failure (Mac: AVATAR_NOT_FOUND returns an empty image).
        catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound) { }
        catch (OperationCanceledException) { }
        catch (Exception) { if (generation == epoch && !bot.UsesSmallImage) { largeError = true; RenderStatus(); } }
    }

    private AvatarActionsView? OpenActions(AvatarVariant variant)
    {
        if (Host is null || Workspace is not { Selected: { Bot: not null } entry } workspace || session is null || session.Saving) return null;
        if (!session.OpenActions()) return null;
        var view = new AvatarActionsView(workspace, entry, variant, session, Host);
        Host.OpenSheet(variant.Label(), view);
        return view;
    }
    // Render seam: opens the image sheet like a tap on the hero image would.
    internal AvatarActionsView? OpenActionsForRender(AvatarVariant variant) => OpenActions(variant);

    private UIElement AiCard(Workspace workspace, ConversationEntry entry, Bot bot)
    {
        var card = new StackPanel();
        card.Children.Add(new TextBlock { Text = AppStrings.ProfileView_AiCard_1, FontSize = 14, FontWeight = FontWeights.Bold, Foreground = InspectorUi.Muted });
        // Mac #1124: the AI's tile, name and one line on what it runs with; the saved choices as badges (the CLI default is said once in the line, never as a badge).
        var head = new Grid { Margin = new Thickness(0, 12, 0, 0) }; head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); head.ColumnDefinitions.Add(new ColumnDefinition());
        var (glyph, tint, symbol) = HarnessLook(bot.Harness); head.Children.Add(SettingsUi.Tile(glyph, tint, 40, symbol));
        var names = new StackPanel { Margin = new Thickness(12, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
        var summary = BotProfileText.AiSummary(bot.Model, bot.ReasoningEffort);
        var harnessName = workspace.Harnesses.Label(bot.Harness);
        names.Children.Add(new TextBlock { Text = harnessName, FontSize = 15, FontWeight = FontWeights.SemiBold, Foreground = InspectorUi.Ink });
        names.Children.Add(new TextBlock { Text = summary, FontSize = 13, Foreground = InspectorUi.Muted, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 2, 0, 0) });
        Grid.SetColumn(names, 1); head.Children.Add(names); System.Windows.Automation.AutomationProperties.SetName(head, harnessName + " " + summary); card.Children.Add(head);
        var badges = new WrapPanel { Margin = new Thickness(0, 8, 0, 0) };
        void AddBadge(string text, SettingsTone tone, string badgeGlyph, string? id = null) { var badge = SettingsUi.Badge(text, tone, badgeGlyph); badge.Margin = new Thickness(0, 4, 6, 0); if (id is not null) System.Windows.Automation.AutomationProperties.SetAutomationId(badge, id); badges.Children.Add(badge); }
        if (bot.Model.Length != 0) AddBadge(bot.Model, SettingsTone.Violet, "\uE950");
        if (bot.ReasoningEffort.Length != 0) AddBadge(AppStrings.ProfileView_AiCard_2(EffortText.Label(bot.ReasoningEffort)), SettingsTone.Gray, "\uEC4A");
        // Older bodies send no account; then no badge.
        if (bot.Account is { Harness: "claude", Slot: { } slot }) AddBadge(AccountText.SlotName(slot), SettingsTone.Green, "\uE77B", "bot-account-slot");
        if (bot.FastMode) AddBadge(AppStrings.ProfileView_AiCard_3, SettingsTone.Orange, "\uE945");
        if (badges.Children.Count != 0) card.Children.Add(badges);
        var screen = InspectorUi.Prominent(AppStrings.ProfileView_AiCard_4, "\uE756"); screen.Margin = new Thickness(0, 12, 0, 0); screen.Click += async (_, _) => await workspace.OpenScreenAsync(); card.Children.Add(screen);
        chartButtons = new StackPanel(); card.Children.Add(chartButtons); RenderCharts(workspace, bot.Id);
        if (ownedCharts?.Id != bot.Id) ChartsTask = LoadChartsAsync(workspace, bot.Id);
        restartButton = InspectorUi.Bordered(AppStrings.ProfileView_AiCard_5, "\uE72C"); restartButton.Background = Brushes.Transparent; restartButton.HorizontalAlignment = HorizontalAlignment.Left; restartButton.Margin = new Thickness(0, 8, 0, 0); card.Children.Add(restartButton);
        restartNote = InspectorUi.Note("", SettingsUi.Green); restartNote.Margin = new Thickness(0, 8, 0, 0); card.Children.Add(restartNote);
        restartError = InspectorUi.Note("", InspectorUi.Red); restartError.Margin = new Thickness(0, 8, 0, 0); card.Children.Add(restartError);
        var id = entry.Target.Id; restartButton.Click += async (_, _) => { if (ConfirmationWindow.Ask(AppStrings.Audit_RestartTitle, AppStrings.Audit_RestartMessage)) await RestartAsync(workspace, id); };
        RenderRestart(id);
        var frame = SettingsUi.Card(card); frame.Padding = new Thickness(16); return frame;
    }

    // Apple DesktopInspector ownedCharts (a91/a92, Owner 2026-11-14): one button per chart this member made (createdBy) that still has tasks (counts.total > 0; Owner 2026-12-06; no counts = shown), read once per member shown.
    // A list that cannot be read (an older server answers 404) shows no buttons; the failure goes to the trace like Apple's diagnostics.
    private (string Id, LatticeChartSummary[] Charts)? ownedCharts;
    private StackPanel? chartButtons;
    public Task ChartsTask { get; private set; } = Task.CompletedTask;
    private async Task LoadChartsAsync(Workspace workspace, string botId)
    {
        ownedCharts = (botId, []); var token = workspace.ConnectionToken;
        try
        {
            var list = await workspace.Management.Api.ChartsAsync(token);
            // A slower read for a member no longer shown must not replace the shown member's.
            if (ownedCharts?.Id != botId) return;
            ownedCharts = (botId, OwnedWithTasks(list.Charts, botId));
            RenderCharts(workspace, botId);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception failure) { System.Diagnostics.Trace.TraceWarning($"GET /api/lattice/charts for the member's chart buttons: {failure.Message}"); }
    }
    internal static LatticeChartSummary[] OwnedWithTasks(IEnumerable<LatticeChartSummary> charts, string botId) => [.. charts.Where(chart => chart.CreatedBy == botId && chart.Counts is not { Total: 0 })];
    private void RenderCharts(Workspace workspace, string botId)
    {
        if (chartButtons is null || workspace.Selected?.Bot?.Id != botId) return;
        chartButtons.Children.Clear();
        if (ownedCharts is not { } owned || owned.Id != botId) return;
        foreach (var chart in owned.Charts)
        {
            var name = LatticeChart.ChartName(chart.Name, chart.CreatedBy, id => workspace.Bots.FirstOrDefault(bot => bot.Id == id)?.Name);
            var button = InspectorUi.Bordered(AppStrings.ProfileView_RenderCharts_1(name), "", wide: true); button.Margin = new Thickness(0, 8, 0, 0);
            var id = chart.ProjectId; button.Click += (_, _) => Host?.OpenLatticeChart(id);
            System.Windows.Automation.AutomationProperties.SetAutomationId(button, "bot-lattice-chart-" + id);
            chartButtons.Children.Add(button);
        }
    }

    // Store-safe original badge per AI (Owner option A): own colour and motif, no third-party logos; an unknown harness gets a chip icon in violet.
    private static (string Glyph, Color Tint, bool Symbol) HarnessLook(string harness) => harness switch
    {
        "claude" => ("\uE706", Color.FromRgb(0xD9, 0x77, 0x57), false), "codex" => ("\uE943", Color.FromRgb(0x10, 0xA3, 0x7F), false), "grok" => ("\uE945", Color.FromRgb(0x1F, 0x29, 0x37), false),
        "cursor" => ("\uE962", Color.FromRgb(0x0E, 0xA5, 0xE9), false), "antigravity" => ("\uE74A", Color.FromRgb(0x61, 0x47, 0xD4), false), "gemini" or "gemini-web" => ("\u25C6", Color.FromRgb(0x3B, 0x82, 0xF6), true),
        _ => ("\uE950", Color.FromRgb(0x61, 0x47, 0xD4), false)
    };

    // Mac BotProfileAISection.onRestart: one POST that the server answers after the new seat is up (180 s). Meanwhile the button reads 「再起動しています…」 and is off;
    // a success is one line, a failure keeps the server's message. Never sent again, and the state belongs to the member it was started for.
    private sealed record RestartState(string Id, string? Note = null, string? Error = null)
    {
        // one-send.machine.json
        public OneSend Flight { get; } = new();
        public bool Busy => Flight.Sending;
    }
    private RestartState? restart;
    private Button? restartButton;
    private TextBlock? restartNote, restartError;
    internal async Task RestartAsync(Workspace workspace, string id)
    {
        if (restart is { Busy: true } && restart.Id == id) return;
        var token = workspace.ConnectionToken; restart = new(id); restart.Flight.Begin(); RenderRestart(id);
        try { await workspace.RestartBotAsync(id, token); await workspace.RefreshManagementAsync(); restart = new(id, Note: AppStrings.ProfileView_RestartAsync_1); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { restart = null; }
        catch (AiNotAllowedException refusal) { restart = new(id, Error: refusal.Message); }
        catch (Exception failure) { restart = new(id, Error: UserError.Text(failure)); }
        RenderRestart(id);
    }
    private void RenderRestart(string id)
    {
        if (restartButton is null || Workspace?.Selected?.Target.Id != id) return;
        var state = restart is { } current && current.Id == id ? current : null;
        InspectorUi.Relabel(restartButton, state?.Busy == true ? AppStrings.ProfileView_RenderRestart_1 : AppStrings.ProfileView_AiCard_5); restartButton.IsEnabled = state?.Busy != true;
        restartNote!.Text = state?.Note ?? ""; restartNote.Visibility = state?.Note is null ? Visibility.Collapsed : Visibility.Visible;
        restartError!.Text = state?.Error ?? ""; restartError.Visibility = state?.Error is null ? Visibility.Collapsed : Visibility.Visible;
    }
    // Render seam: the in-progress and success states of the restart, which would need a POST the mock never answers.
    internal void SetRestartForRender(string id, bool busy) { restart = busy ? new(id) : new(id, Note: AppStrings.ProfileView_RestartAsync_1); if (busy) restart.Flight.Begin(); RenderRestart(id); }

    private UIElement EditButton(Workspace workspace, ConversationEntry entry)
    {
        var edit = InspectorUi.Prominent(entry.Target.IsRoom ? AppStrings.MainWindow_xaml_ShowRoomSheet_2 : AppStrings.MemberEditors_MemberEditorWindow_1, ""); edit.Margin = new Thickness(0);
        edit.Click += (_, _) => { if (entry.Target.IsRoom) Host?.EditRoom(entry.Target.Id); else Host?.EditMember(entry.Target.Id); };
        return edit;
    }
    // Mac ProfileDetailCard: an icon and a title in the section's tint on a tinted card; text over 120 characters folds to 4 lines until 「続きを読む」.
    internal const int FoldLength = 120;
    private static Border DetailCard(string title, string glyph, Color tint, string value)
    {
        var tone = new SolidColorBrush(tint); tone.Freeze();
        var item = new StackPanel();
        var heading = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 8) };
        heading.Children.Add(SettingsUi.Glyph(glyph, 14, tone));
        heading.Children.Add(new TextBlock { Text = title, FontSize = 14, FontWeight = FontWeights.Bold, Foreground = tone, Margin = new Thickness(7, 0, 0, 0) });
        item.Children.Add(heading);
        var body = Body(value.Length == 0 ? AppStrings.FeatureEditor_InitializeAsync_7 : value, value.Length == 0 ? InspectorUi.Muted : InspectorUi.Ink, title); item.Children.Add(body);
        if (value.Length > FoldLength)
        {
            body.MaxLines = 4;
            var more = InspectorUi.Plain(new TextBlock { Text = AppStrings.ProfileView_DetailCard_2, FontSize = 14, FontWeight = FontWeights.SemiBold, Foreground = InspectorUi.Violet }, AppStrings.ProfileView_DetailCard_2); more.HorizontalAlignment = HorizontalAlignment.Left; more.Margin = new Thickness(0, 8, 0, 0);
            more.Click += (_, _) => { body.ClearValue(TextBox.MaxLinesProperty); item.Children.Remove(more); };
            item.Children.Add(more);
        }
        return new Border { Child = item, Padding = new Thickness(14), CornerRadius = new CornerRadius(14), Background = new SolidColorBrush(Color.FromArgb(0x0F, tint.R, tint.G, tint.B)) };
    }
    private static TextBox Body(string text, Brush color, string name)
    {
        var body = new TextBox { Text = text, Foreground = color, Margin = new Thickness(-2, 0, 0, 0) }; body.SetResourceReference(StyleProperty, "SelectableBody");
        System.Windows.Automation.AutomationProperties.SetName(body, name); return body;
    }
}
