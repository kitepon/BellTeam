using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using BellTeam.Core;
using static BellTeam.Linux.LatticeLook;

namespace BellTeam.Linux;

/// <summary>
/// 担当 in a chart narrower than the wide layout (screen-spec 工程表, as the iPhone's compactTasks): 接続, then the cards as one vertical list, grouped 段ごと or 担当ごと.
/// </summary>
internal sealed class LatticeTaskList : StackPanel
{
    // 段ごと ("depth") / 担当ごと ("owner"), remembered while the app is open.
    internal static string Grouping { get; set; } = "depth";
    public event Action<string>? CardOpened;
    private readonly Func<string, string, Task<Bitmap>>? avatar;
    private readonly Dictionary<string, Control> rows = [];
    private readonly Dictionary<string, Border> frames = [];
    private (LatticeSnapshot Snapshot, DateTimeOffset Now, Control Connections)? shown;
    private string? selected;
    private HashSet<string>? lit;

    public LatticeTaskList(Func<string, string, Task<Bitmap>>? avatar)
    {
        this.avatar = avatar; Spacing = 8; Margin = new Thickness(16, 4, 16, 24); Background = Brushes.Transparent;
    }
    public Rect? CardRect(string id) => rows.TryGetValue(id, out var row) && row.Bounds.Height > 0 && row.TranslatePoint(new Point(), this) is { } at
        ? new Rect(at.X + Margin.Left, at.Y + Margin.Top, row.Bounds.Width, row.Bounds.Height) : null;
    public Control? CardElement(string id) => rows.GetValueOrDefault(id);

    public void Show(LatticeSnapshot snapshot, DateTimeOffset now, Control connections)
    {
        shown = (snapshot, now, connections);
        Children.Clear(); rows.Clear(); frames.Clear();
        Children.Add(Text(LinuxStrings.LatticeWindow_LatticeChartPage_3, 19, Ink, FontWeight.Bold));
        Children.Add(connections);
        var heading = new DockPanel { Margin = new Thickness(0, 8, 0, 0) };
        var picker = new Border
        {
            Child = Row(LatticeChartPage.Segment(LinuxStrings.LatticeTaskList_ByDepth, Grouping == "depth", "lattice-group-depth", () => Group("depth")),
                LatticeChartPage.Segment(LinuxStrings.LatticeTaskList_ByOwner, Grouping == "owner", "lattice-group-owner", () => Group("owner"))),
            CornerRadius = new CornerRadius(10), Padding = new Thickness(3), Background = Brush(Muted, 0x1F)
        };
        DockPanel.SetDock(picker, Dock.Right); heading.Children.Add(picker);
        heading.Children.Add(Text(LinuxStrings.LatticeTaskList_Tasks, 19, Ink, FontWeight.Bold));
        Children.Add(heading);
        var layout = LatticeChart.Layout(snapshot); var ownerOf = LatticeChart.Owner(snapshot);
        var cards = snapshot.Cards.GroupBy(card => card.Id).ToDictionary(group => group.Key, group => group.First());
        var groups = layout.Order.GroupBy(id => Grouping == "depth" ? layout.Cards[id].Depth : layout.Cards[id].Lane).OrderBy(group => group.Key);
        foreach (var group in groups)
        {
            var title = Text(Grouping == "depth" ? LinuxStrings.LatticeTaskList_Depth(group.Key + 1) : LatticeChart.NameOf(layout.Lanes[group.Key].Member), 12, Muted, FontWeight.SemiBold);
            title.Margin = new Thickness(4, 8, 0, 0); Children.Add(title);
            foreach (var id in group)
            {
                var row = CardRow(snapshot, cards[id], ownerOf(cards[id]), now);
                rows[id] = row; Children.Add(row);
            }
        }
        Apply();
    }
    private void Group(string grouping)
    {
        if (Grouping == grouping || shown is not { } last) return;
        Grouping = grouping; Show(last.Snapshot, last.Now, last.Connections);
    }

    public void Select(string? id) { selected = id; Apply(); }
    public void Highlight(string? botId)
    {
        lit = botId is null || shown is not { } last ? null : LatticeChart.Highlight(last.Snapshot, botId).Cards;
        Apply();
    }
    private void Apply()
    {
        foreach (var (id, row) in rows) row.Opacity = lit is null || lit.Contains(id) ? 1 : .28;
        foreach (var (id, frame) in frames) frame.BorderBrush = id == selected ? Brush(Violet) : Brushes.Transparent;
    }

    private Control CardRow(LatticeSnapshot snapshot, LatticeCard card, LatticePerson? owner, DateTimeOffset now)
    {
        var accent = owner is { Known: true } ? Accent(owner) : Violet; var info = LatticeChart.StateInfo(card.State);
        var finished = LatticeChart.Finished(card.State); var oldest = LatticeChart.Oldest(snapshot, card.Id);
        var body = new DockPanel();
        var glyph = StateGlyph(card.State, 18, accent); glyph.Margin = new Thickness(0, 0, 10, 0); DockPanel.SetDock(glyph, Dock.Left); body.Children.Add(glyph);
        var face = new Grid { Width = 30, Height = 30, Margin = new Thickness(8, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };
        face.Children.Add(new LatticeAvatar(owner, 26, avatar) { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center });
        if (card.State == "in-progress") face.Children.Add(Arc(30, accent, 1.8));
        DockPanel.SetDock(face, Dock.Right); body.Children.Add(face);
        var lines = new StackPanel { Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
        if (oldest is not null) lines.Children.Add(Text(OldestText(oldest), 11, Orange, FontWeight.Bold, wrap: true));
        var title = Text(LatticeChart.Title(card), 14.5, finished ? Muted : Ink, finished ? FontWeight.Normal : FontWeight.SemiBold, wrap: true);
        if (card.State == "retired") title.TextDecorations = TextDecorations.Strikethrough;
        lines.Children.Add(title);
        var done = card.DoneCondition is { Length: > 0 } condition ? " · " + condition : "";
        var detail = card.State switch
        {
            "in-progress" => $"{info.Badge} · {LatticeChart.SinceText(card.StartedAt, now)}{done}",
            "blocked" => $"{info.Badge} · {card.BlockedReason}",
            "ready" or "pending" => info.Badge + done,
            _ => null
        };
        if (detail is not null)
        {
            var line = Text(detail, 11.5, card.State == "blocked" ? Red : Muted, wrap: true); line.MaxLines = 2; line.TextTrimming = TextTrimming.CharacterEllipsis;
            lines.Children.Add(line);
        }
        var open = LatticeChart.OpenConnections(card).Count();
        if (open > 0) lines.Children.Add(Row(Shape(LinkGeometry, 11, Violet), Spaced(Text(LinuxStrings.LatticeBoard_CardView_1(open), 10.5, Violet, FontWeight.Bold), 3)));
        body.Children.Add(lines);
        var shell = new Border
        {
            Child = body, CornerRadius = new CornerRadius(14), Padding = new Thickness(12, finished ? 9 : 12), BorderThickness = new Thickness(oldest is null ? 1.2 : 4),
            Background = card.State switch { "in-progress" => Brush(accent, 0x1A), "blocked" => Brush(Red, 0x17), _ => Brush(Colors.White, finished ? (byte)0xB3 : (byte)0xF7) },
            BorderBrush = oldest is not null ? Brush(Orange) : card.State switch { "ready" => Brush(accent, 0xCC), "in-progress" => Brush(accent, 0x66), "blocked" => Brush(Red, 0x8C), "pending" => Brush(Muted, 0x73), _ => Brush(LatticeLook.Line) }
        };
        var frame = new Border { Child = shell, CornerRadius = new CornerRadius(17), BorderThickness = new Thickness(2), BorderBrush = Brushes.Transparent };
        frames[card.Id] = frame;
        var button = Plain(frame, OldestName(oldest, LatticeChart.CardLabel(card, owner)));
        button.HorizontalAlignment = HorizontalAlignment.Stretch; button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Click += (_, _) => CardOpened?.Invoke(card.Id);
        AutomationProperties.SetAutomationId(button, "lattice-card");
        return button;
    }
}
