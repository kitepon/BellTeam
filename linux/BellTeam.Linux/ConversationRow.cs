using Avalonia.Automation;
using Avalonia;
using Avalonia.Animation;
using Avalonia.Animation.Easings;
using Avalonia.Controls;
using Avalonia.Controls.Documents;
using Avalonia.Controls.Shapes;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Styling;
using BellTeam.Core;

namespace BellTeam.Linux;

// One member or room row of the sidebar (Mac SidebarRow): avatar with the presence dot, name and fast badge, the summary and the red seat-launch line.
internal static class EntryNames
{
    // A member's own name; the server's display name also carries the position ("Guide Initial setup"), which the screens show apart.
    internal static string OwnName(this ConversationEntry entry) => entry.Bot?.Name is { Length: > 0 } name ? name : entry.Name;
}

public sealed class ConversationRow : Button
{
    private readonly AvatarTile avatar = new() { Width = 57.6, Height = 57.6 };
    private readonly Ellipse presence = new() { Width = 9, Height = 9, HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Bottom, Stroke = Brushes.White, StrokeThickness = 2 };
    private readonly Run name = new() { FontSize = 16, FontWeight = FontWeight.SemiBold };
    private readonly Run position = new() { FontSize = 12, Foreground = BellTheme.Muted };
    private readonly Run badge = new() { FontSize = 12, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Violet };
    private readonly Run pinMark = new() { FontSize = 12 };
    private readonly MenuItem pin = new();
    private readonly ContextMenu menu = new();
    private readonly TextBlock summary = new() { Foreground = BellTheme.Muted, FontSize = 12, LineHeight = 15, Margin = new Thickness(0, 3, 0, 0), TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly TextBlock seatLaunch = new() { Foreground = BellTheme.Red, FontSize = 12, LineHeight = 15, MaxLines = 2, Margin = new Thickness(0, 3, 0, 0), TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.CharacterEllipsis };
    // limit-wait.md: amber, not the launch notice's red, since the member only waits.
    private readonly TextBlock limitWait = new() { Foreground = new SolidColorBrush(Color.Parse("#8F5200")), FontSize = 12, LineHeight = 15, MaxLines = 2, Margin = new Thickness(0, 3, 0, 0), TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly TextBlock seatApproval = new() { Foreground = new SolidColorBrush(Color.FromRgb(184, 106, 0)), FontSize = 12, FontWeight = FontWeight.SemiBold, LineHeight = 15, Margin = new Thickness(0, 3, 0, 0) };
    // work-graph behavior-spec "Active clones": ×total before the name; the badge never truncates, the name gives up the width.
    private readonly TextBlock cloneText = new() { Foreground = Brushes.White, FontSize = 11, FontWeight = FontWeight.Bold };
    private readonly Border cloneBadge = new() { Background = BellTheme.Violet, CornerRadius = new CornerRadius(99), Padding = new Thickness(6, 0), Margin = new Thickness(0, 0, 6, 0), VerticalAlignment = VerticalAlignment.Center };
    private CancellationTokenSource? pulse;
    public ConversationEntry Entry { get; private set; }

    public ConversationRow(LinuxWorkspace workspace, ConversationEntry entry, Action<ConversationEntry> select)
    {
        Entry = entry; avatar.Workspace = workspace;
        Classes.Add("plain"); Classes.Add("row"); Background = Brushes.Transparent; Foreground = BellTheme.Ink; FontWeight = FontWeight.Normal; FontSize = 16;
        var texts = new StackPanel { Margin = new Thickness(8, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
        var title = new TextBlock { TextTrimming = TextTrimming.CharacterEllipsis, };
        title.Inlines!.Add(name); title.Inlines.Add(position); title.Inlines.Add(badge); title.Inlines.Add(pinMark);
        cloneBadge.Child = cloneText; DockPanel.SetDock(cloneBadge, Dock.Left);
        texts.Children.Add(new DockPanel { Children = { cloneBadge, title } }); texts.Children.Add(summary); texts.Children.Add(seatLaunch); texts.Children.Add(limitWait); texts.Children.Add(seatApproval);
        var tile = new Grid { Width = 57.6, Height = 57.6, VerticalAlignment = VerticalAlignment.Center, Children = { avatar, presence } };
        var grid = new Grid { ColumnDefinitions = new ColumnDefinitions("57.6,*"), Children = { tile, texts } };
        Grid.SetColumn(texts, 1); Content = grid;
        Click += (_, _) => select(Entry);
        // a480: right-click (a long press on Android) pins or unpins a member; the order then comes back from the server's roster.
        menu.Items.Add(pin);
        pin.Click += async (_, _) =>
        {
            try { await workspace.SetPinnedAsync(Entry.Target.Id, !Entry.Pinned); }
            catch (Exception error) when (error is not OperationCanceledException) { workspace.ReportActionError(LinuxStrings.ConversationRow_ConversationRow_1(error.Message)); }
        };
        Update(entry);
    }

    public void Update(ConversationEntry entry)
    {
        var working = entry.Working;
        Entry = entry;
        if (avatar.Entry?.AvatarUrl != entry.AvatarUrl || avatar.Entry?.Name != entry.Name || avatar.Entry?.Bot?.Color != entry.Bot?.Color || avatar.Entry?.Bot?.Avatar != entry.Bot?.Avatar) avatar.Entry = entry;
        name.Text = entry.OwnName(); position.Text = entry.Bot?.Position is { Length: > 0 } held ? "  " + held : ""; badge.Text = entry.FastModeBadge; pinMark.Text = entry.Pinned ? "  📌" : "";
        pin.Header = entry.Pinned ? LinuxStrings.ConversationRow_Update_1 : LinuxStrings.ConversationRow_Update_2; ContextMenu = entry.IsMember ? menu : null;
        cloneText.Text = entry.CloneBadge ?? ""; cloneBadge.IsVisible = entry.CloneBadge is not null;
        summary.Text = entry.PreviewText; summary.MaxLines = entry.IsMember ? 2 : 1;
        seatLaunch.Text = entry.SeatLaunchLine; seatLaunch.IsVisible = entry.SeatLaunchLine is not null;
        limitWait.Text = entry.LimitWaitLine; limitWait.IsVisible = entry.LimitWaitLine is not null;
        seatApproval.Text = entry.SeatApprovalBadge ?? ""; seatApproval.IsVisible = entry.SeatApprovalBadge is not null;
        presence.IsVisible = entry.IsMember;
        presence.Fill = entry.PresenceTone switch { PresenceTone.Working => BellTheme.Red, PresenceTone.Online => BellTheme.Mint, _ => BellTheme.Line };
        AutomationProperties.SetName(presence, entry.PresenceLabel);
        // Mac BotPresenceDot: pulsing 0.8 s while the member is working.
        pulse?.Cancel(); pulse?.Dispose(); pulse = null; presence.Opacity = 1;
        if (!working) return;
        var animation = new Animation
        {
            Duration = TimeSpan.FromSeconds(.8), IterationCount = IterationCount.Infinite, PlaybackDirection = PlaybackDirection.Alternate, Easing = new SineEaseInOut(),
            Children = { new KeyFrame { Cue = new Cue(0), Setters = { new Setter(OpacityProperty, 1.0) } }, new KeyFrame { Cue = new Cue(1), Setters = { new Setter(OpacityProperty, .25) } } }
        };
        pulse = new CancellationTokenSource(); _ = animation.RunAsync(presence, pulse.Token);
    }
    public Task LoadTask => avatar.LoadTask;
    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e) { pulse?.Cancel(); base.OnDetachedFromVisualTree(e); }
    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e) { base.OnAttachedToVisualTree(e); if (Entry.Working) Update(Entry); }
    protected override Type StyleKeyOverride => typeof(Button);
}
