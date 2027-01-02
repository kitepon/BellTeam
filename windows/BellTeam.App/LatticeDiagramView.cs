using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shapes;
using BellTeam.Core;
using static BellTeam.App.LatticeLook;
using Path = System.Windows.Shapes.Path;

namespace BellTeam.App;

/// <summary>What the 図面 view asks of the chart page. Open gives the stream of one diagram (null = the server picks) for a visit (task = card id or null).</summary>
internal sealed record LatticeDiagramActions(Func<string?, string?, DiagramViewFeed.Opener> Open, Action<string> OpenTask, Action<string> LeaveTask,
    Func<DiagramTask, LatticePerson?> Person, Func<string, string, Task<System.Windows.Media.Imaging.BitmapSource>> Avatar);

/// <summary>
/// The 図面 view of one chart (diagram-view app-contract.md): one server-laid-out diagram at a time with pan and zoom, drill-down, the way back and the list of a part.
/// Holds the trail as long as the chart page lives; the stream runs only between Start and Stop.
/// </summary>
internal sealed class LatticeDiagramView : Grid
{
    private static readonly Color Blue = Color.FromRgb(0x2F, 0x6F, 0xDB), Orange = Color.FromRgb(0xD9, 0x73, 0x00);
    private readonly LatticeDiagramActions actions;
    private readonly DockPanel bar = new() { Margin = new Thickness(4, 0, 4, 8), LastChildFill = true };
    private readonly Canvas canvas = new();
    private readonly ScrollViewer scroller;
    private readonly ContentControl message = new() { Focusable = false };
    private readonly Border side = new() { Width = 300, Margin = new Thickness(8, 0, 0, 0), Visibility = Visibility.Collapsed };
    private readonly WrapPanel legend = new() { Margin = new Thickness(4, 8, 4, 0) };
    private readonly StackPanel notes = new() { VerticalAlignment = VerticalAlignment.Top, HorizontalAlignment = HorizontalAlignment.Center, IsHitTestVisible = false };
    // One clock for every blinking box, so they are all in the same phase.
    private readonly AnimationClock blink = new DoubleAnimation(1, .2, TimeSpan.FromMilliseconds(800)) { AutoReverse = true, RepeatBehavior = RepeatBehavior.Forever }.CreateClock();
    private readonly Dictionary<string, Point> places = [];
    private CancellationToken connection;
    private CancellationTokenSource? run;
    private string? selected;
    private string? drawn;
    private bool placed;
    private Point? drag;

    public DiagramTrail Trail { get; }
    internal DiagramViewFeed? Feed { get; private set; }
    public bool Running => run is not null;

    public LatticeDiagramView(LatticeDiagramActions actions, string? task = null)
    {
        this.actions = actions; Trail = new DiagramTrail(task);
        RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto }); RowDefinitions.Add(new RowDefinition()); RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        ColumnDefinitions.Add(new ColumnDefinition()); ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        SetColumnSpan(bar, 2); Children.Add(bar);
        scroller = new ScrollViewer { Content = canvas, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, PanningMode = PanningMode.Both, Background = Brush(Colors.White, 0xB8), Focusable = true };
        canvas.HorizontalAlignment = HorizontalAlignment.Center; canvas.VerticalAlignment = VerticalAlignment.Center;
        SetRow(scroller, 1); Children.Add(scroller); SetRow(notes, 1); Children.Add(notes); SetRow(message, 1); Children.Add(message);
        SetRow(side, 1); SetColumn(side, 1); Children.Add(side);
        SetRow(legend, 2); SetColumnSpan(legend, 2); Children.Add(legend);
        // shortcut: no touch pinch (wheel, touchpad and the buttons zoom), add ManipulationDelta when a touch PC asks.
        scroller.PreviewMouseWheel += (_, e) => { if ((Keyboard.Modifiers & ModifierKeys.Control) == 0) return; Zoom(e.Delta > 0 ? 1.15 : 1 / 1.15); e.Handled = true; };
        scroller.PreviewMouseLeftButtonDown += (_, e) => { if (e.OriginalSource is Canvas or ScrollViewer or ScrollContentPresenter) { drag = e.GetPosition(scroller); scroller.CaptureMouse(); } };
        scroller.PreviewMouseMove += (_, e) =>
        {
            if (drag is not { } from) return;
            var at = e.GetPosition(scroller);
            scroller.ScrollToHorizontalOffset(scroller.HorizontalOffset - (at.X - from.X)); scroller.ScrollToVerticalOffset(scroller.VerticalOffset - (at.Y - from.Y)); drag = at;
        };
        scroller.PreviewMouseLeftButtonUp += (_, _) => { drag = null; scroller.ReleaseMouseCapture(); };
        scroller.SizeChanged += (_, _) => { if (Trail.Current.Scale == 0) Scale(); };
        Render();
    }

    public void Start(CancellationToken token)
    {
        if (run is not null && connection == token) return;
        Stop(); connection = token; Connect();
    }
    public void Stop() { Keep(); run?.Cancel(); run = null; }
    // もう一度 and every diagram opened: a new stream of the level on top.
    private void Connect()
    {
        run?.Cancel();
        var source = run = CancellationTokenSource.CreateLinkedTokenSource(connection);
        var feed = Feed = new DiagramViewFeed();
        placed = false; drawn = null; places.Clear();
        feed.Changed += () => { if (ReferenceEquals(Feed, feed) && !source.IsCancellationRequested) Render(); };
        Render();
        _ = feed.RunAsync(actions.Open(Trail.Current.Diagram, Trail.Task), source.Token);
    }
    private void Keep()
    {
        if (!placed) return;
        Trail.Current.X = scroller.HorizontalOffset; Trail.Current.Y = scroller.VerticalOffset;
    }
    internal void Open(string diagram) { Keep(); selected = null; Trail.Open(diagram); Connect(); }
    internal bool Back()
    {
        Keep(); selected = null;
        if (Trail.Back()) { Connect(); return true; }
        if (Trail.Task is not { } task) return false;
        actions.LeaveTask(task);
        return true;
    }
    /// <summary>Esc: the list of a part first, then one level back.</summary>
    internal bool Escape()
    {
        if (selected is null) return Back();
        selected = null; Render();
        return true;
    }

    internal void Render()
    {
        var feed = Feed; var snapshot = feed?.Snapshot; var state = feed?.Connection ?? DiagramConnection.Connecting;
        // The open diagram no longer exists: one level back. On the first level it reads as 図面 is empty.
        if (state == DiagramConnection.Gone && Trail.Previous is not null) { selected = null; Trail.Back(); Connect(); return; }
        var diagram = state is DiagramConnection.Gone or DiagramConnection.NotFound ? null : snapshot?.Diagram;
        if (diagram is not null) Trail.Current.Title = diagram.Title;
        RenderBar(snapshot, diagram);
        RenderNotes(snapshot, diagram, state);
        message.Content = diagram is not null ? null : state switch
        {
            DiagramConnection.Gone => LatticeWindow.Notice(AppStrings.LatticeDiagram_Empty, null, null),
            DiagramConnection.NotFound => LatticeWindow.Notice(LatticeChart.NotFound, null, null),
            DiagramConnection.Login => LatticeWindow.Notice(LatticeChart.LoginRequired, null, null),
            DiagramConnection.Unavailable => LatticeWindow.Notice(AppStrings.LatticeDiagram_Unavailable, null, (AppStrings.LatticeDiagram_Retry, Connect)),
            _ => snapshot?.Status switch
            {
                "building" => LatticeWindow.Notice(AppStrings.LatticeDiagram_Building, null, null),
                "empty" => LatticeWindow.Notice(AppStrings.LatticeDiagram_Empty, null, null),
                "failed" => LatticeWindow.Notice(AppStrings.LatticeDiagram_Failed, null, (AppStrings.LatticeDiagram_Retry, Connect)),
                _ => LatticeWindow.Notice(state == DiagramConnection.Reconnecting ? LatticeChart.Reconnecting : AppStrings.FeatureEditor_InitializeAsync_1, null, null),
            },
        };
        var focused = (Keyboard.FocusedElement as FrameworkElement)?.Tag as string;
        Draw(diagram);
        RenderSide(diagram);
        RenderLegend(diagram);
        if (focused is not null) canvas.Children.OfType<Button>().FirstOrDefault(button => button.Tag as string == focused)?.Focus();
    }

    private void RenderBar(DiagramSnapshot? snapshot, Diagram? diagram)
    {
        bar.Children.Clear();
        if (diagram is not null)
        {
            var zoom = new StackPanel { Orientation = Orientation.Horizontal };
            zoom.Children.Add(Tool("\uE71F", AppStrings.LatticeDiagram_ZoomOut, "lattice-diagram-zoom-out", () => Zoom(1 / 1.25)));
            zoom.Children.Add(Tool("\uE9A6", AppStrings.LatticeDiagram_Fit, "lattice-diagram-fit", () => { Trail.Current.Scale = ScaleFor(opening: false); Scale(); }));
            zoom.Children.Add(Tool("\uE8A3", AppStrings.LatticeDiagram_ZoomIn, "lattice-diagram-zoom-in", () => Zoom(1.25)));
            DockPanel.SetDock(zoom, Dock.Right); bar.Children.Add(zoom);
        }
        var way = new WrapPanel();
        if (Trail.Previous is not null || Trail.Task is not null)
        {
            var name = Trail.Previous is { } previous ? previous.Title ?? AppStrings.LatticeDiagram_View : AppStrings.LatticeDiagram_TaskDetail;
            var back = Action("‹ " + AppStrings.LatticeDiagram_Back(name), ""); back.Click += (_, _) => Back();
            System.Windows.Automation.AutomationProperties.SetAutomationId(back, "lattice-diagram-back"); way.Children.Add(back);
        }
        foreach (var above in snapshot?.Path ?? [])
        {
            var id = above.Id; var link = Action((above.Title ?? AppStrings.LatticeDiagram_View) + " ›", ""); link.Margin = new Thickness(0, 0, 4, 0); link.Click += (_, _) => Open(id);
            System.Windows.Automation.AutomationProperties.SetAutomationId(link, "lattice-diagram-path"); way.Children.Add(link);
        }
        if (diagram is not null) { var title = Text(diagram.Title, 15, Ink, FontWeights.Bold); title.Margin = new Thickness(4, 0, 0, 0); way.Children.Add(title); }
        bar.Children.Add(way);
    }
    private static Button Tool(string glyph, string name, string id, Action run)
    {
        var button = Plain(Glass(new Border { Child = Icon(glyph, 14, Ink), Width = 20, Height = 20 }, 10, new Thickness(7), 0xE6), name);
        button.ToolTip = name; button.Margin = new Thickness(6, 0, 0, 0); button.Click += (_, _) => run();
        System.Windows.Automation.AutomationProperties.SetAutomationId(button, id);
        return button;
    }

    private void RenderNotes(DiagramSnapshot? snapshot, Diagram? diagram, DiagramConnection state)
    {
        notes.Children.Clear();
        if (diagram is null) return;
        void Note(string text)
        {
            var label = Text(text, 13, Ink, null, TextWrapping.Wrap); System.Windows.Automation.AutomationProperties.SetAutomationId(label, "lattice-diagram-note");
            var glass = Glass(label, 14, new Thickness(14, 7, 14, 7), 0xF2); glass.Margin = new Thickness(0, 8, 0, 0); glass.HorizontalAlignment = HorizontalAlignment.Center; notes.Children.Add(glass);
        }
        if (state == DiagramConnection.Login) Note(LatticeChart.LoginRequired);
        else if (state != DiagramConnection.Live) Note(state == DiagramConnection.Unavailable ? AppStrings.LatticeDiagram_Unavailable : LatticeChart.Reconnecting);
        if (snapshot!.Degraded.Length > 0) Note(AppStrings.LatticeDiagram_Stale);
        if (Trail.Task is not null && Trail.Previous is null && diagram.Kind == "index" && !diagram.Nodes.Any(node => node.Focus)) Note(AppStrings.LatticeDiagram_NoFocus);
    }

    private void Zoom(double factor)
    {
        if (Feed?.Snapshot?.Diagram is null) return;
        var scale = canvas.LayoutTransform is ScaleTransform now ? now.ScaleX : 1;
        Trail.Current.Scale = Math.Clamp(scale * factor, Math.Min(.15, scale), 4); Scale();
    }
    private void Scale()
    {
        if (canvas.Width is not > 0 || canvas.Height is not > 0) return;
        var scale = Trail.Current.Scale;
        if (scale == 0) scale = ScaleFor(opening: true);
        canvas.LayoutTransform = new ScaleTransform(scale, scale);
    }
    private double ScaleFor(bool opening) =>
        scroller.ActualWidth > 0 ? FitScale(scroller.ActualWidth - 12, scroller.ActualHeight - 12, canvas.Width, canvas.Height, opening) : 1;
    /// <summary>Never above 1. A diagram opens no smaller than readable; the Fit button shows all of it.</summary>
    internal static double FitScale(double width, double height, double diagramWidth, double diagramHeight, bool opening) =>
        Math.Clamp(Math.Min(width / diagramWidth, height / diagramHeight), opening ? .6 : .05, 1);

    private void Draw(Diagram? diagram)
    {
        canvas.Children.Clear();
        scroller.Visibility = diagram is null ? Visibility.Collapsed : Visibility.Visible;
        if (diagram is null) return;
        canvas.Width = diagram.Width; canvas.Height = diagram.Height; canvas.Background = Brushes.Transparent;
        // Groups are the frames of their nodes, so they lie under the lines and the boxes.
        foreach (var node in diagram.Nodes.Where(node => node.Kind == "group")) Add(node, diagram);
        foreach (var edge in diagram.Edges) Add(edge);
        foreach (var node in diagram.Nodes.Where(node => node.Kind != "group")) Add(node, diagram);
        places.Clear(); foreach (var node in diagram.Nodes) places[node.Id] = new(node.X, node.Y);
        drawn = diagram.Id;
        Scale();
        if (placed) return;
        placed = true; scroller.UpdateLayout(); Scale(); scroller.UpdateLayout();
        var (x, y) = (Trail.Current.X, Trail.Current.Y);
        // First look from 「図面で見る」: the task's box in the middle, not the top left corner.
        if (x == 0 && y == 0 && (diagram.Nodes.FirstOrDefault(node => node.Focus && node.Kind != "group") ?? diagram.Nodes.FirstOrDefault(node => node.Focus)) is { } focus)
        {
            var scale = ((ScaleTransform)canvas.LayoutTransform).ScaleX;
            (x, y) = ((focus.X + focus.W / 2) * scale - scroller.ViewportWidth / 2, (focus.Y + focus.H / 2) * scale - scroller.ViewportHeight / 2);
        }
        scroller.ScrollToHorizontalOffset(x); scroller.ScrollToVerticalOffset(y);
    }

    private static Color? Tint(IReadOnlyList<string> marks) => DiagramView.Fill(marks) switch { "removed" => Orange, "changed" => Red, "planned" => Blue, _ => null };
    // Colour is never the only sign: every mark has its symbol and its word.
    private static IEnumerable<(string Symbol, string Word)> Signs(bool working, bool focus, IReadOnlyList<string> marks)
    {
        if (focus) yield return ("◎", AppStrings.LatticeDiagram_Focus);
        if (working) yield return ("▶", AppStrings.LatticeDiagram_Working);
        if (marks.Contains("planned")) yield return ("◇", AppStrings.LatticeDiagram_Planned);
        if (marks.Contains("changed")) yield return ("◆", AppStrings.LatticeDiagram_Changed);
        if (marks.Contains("removed")) yield return ("✕", AppStrings.LatticeDiagram_Removed);
    }
    private void Blink(UIElement element) { if (Motion) element.ApplyAnimationClock(OpacityProperty, blink); }

    private void Add(DiagramNode node, Diagram diagram)
    {
        var tint = Tint(node.Marks);
        var group = node.Kind == "group";
        var radius = node.Kind switch { "store" => 22, "state" or "any" or "final" => 16, "port" or "external" => 3, _ => 10 };
        var shape = new Grid();
        shape.Children.Add(new Rectangle { RadiusX = radius, RadiusY = radius, Fill = Brush(tint ?? Colors.White, tint is null ? (byte)(group ? 0x40 : 0xF7) : (byte)0x2E), Stroke = Brush(tint ?? Muted, tint is null ? (byte)0x99 : (byte)0xFF), StrokeThickness = 1.3,
            StrokeDashArray = group || node.Kind == "external" ? [4, 3] : null });
        if (node.Kind == "final") shape.Children.Add(new Rectangle { RadiusX = 12, RadiusY = 12, Margin = new Thickness(4), Stroke = Brush(tint ?? Muted), StrokeThickness = 1 });
        if (node.Working) { var pulse = new Rectangle { RadiusX = radius, RadiusY = radius, Margin = new Thickness(-3), Stroke = Brush(tint ?? Violet), StrokeThickness = 3.5 }; Blink(pulse); shape.Children.Add(pulse); }
        if (node.Focus) shape.Children.Add(new Rectangle { RadiusX = radius + 4, RadiusY = radius + 4, Margin = new Thickness(-7), Stroke = Brush(Ink), StrokeThickness = 2.5 });
        var signs = Signs(node.Working, node.Focus, node.Marks).ToList();
        var name = node.Kind == "any" ? AppStrings.LatticeDiagram_AnyState : node.Title;
        var head = (signs.Count > 0 ? string.Concat(signs.Select(sign => sign.Symbol)) + " " : "") + (node.Initial ? "● " : "") + name;
        var words = new StackPanel { VerticalAlignment = group ? VerticalAlignment.Top : VerticalAlignment.Center, Margin = new Thickness(8, 4, 8, 4) };
        var title = Text(head, 13, Ink, FontWeights.SemiBold, TextWrapping.Wrap); title.TextAlignment = TextAlignment.Center; title.TextTrimming = TextTrimming.CharacterEllipsis; title.MaxHeight = Math.Max(18, node.H - 8);
        words.Children.Add(title);
        if (node.Note is { Length: > 0 } note && node.H >= 54) { var small = Text(note, 11, Muted); small.TextAlignment = TextAlignment.Center; small.TextTrimming = TextTrimming.CharacterEllipsis; words.Children.Add(small); }
        shape.Children.Add(words);
        var spoken = string.Join(", ", new[] { name, node.Note }.Concat(signs.Select(sign => sign.Word)).Where(text => text is { Length: > 0 }));
        FrameworkElement element;
        var pressable = node.Opens is not null || node.Kind == "part" || node.Related.Length > 0 || node.Tasks.Length > 0;
        if (pressable)
        {
            var button = Plain(shape, spoken); button.Tag = "node:" + node.Id; var id = node.Id; var opens = node.Opens;
            button.Click += (_, _) => { if (opens is not null) Open(opens); else { selected = id; Render(); } };
            element = button;
        }
        else { element = shape; System.Windows.Automation.AutomationProperties.SetName(element, spoken); }
        element.ToolTip = spoken; element.Width = node.W; element.Height = node.H;
        Canvas.SetLeft(element, node.X); Canvas.SetTop(element, node.Y); canvas.Children.Add(element);
        // A part that had to move slides from its old place.
        if (Motion && drawn == diagram.Id && places.TryGetValue(node.Id, out var old) && (old.X != node.X || old.Y != node.Y))
        {
            element.BeginAnimation(Canvas.LeftProperty, new DoubleAnimation(old.X, node.X, TimeSpan.FromMilliseconds(350)) { EasingFunction = Spring });
            element.BeginAnimation(Canvas.TopProperty, new DoubleAnimation(old.Y, node.Y, TimeSpan.FromMilliseconds(350)) { EasingFunction = Spring });
        }
    }

    private void Add(DiagramEdge edge)
    {
        var points = edge.Points.Where(point => point.Length >= 2).Select(point => new Point(point[0], point[1])).ToList();
        if (points.Count < 2) return;
        var lifeline = edge.Style == "lifeline";
        var color = Tint(edge.Marks) ?? (edge.Working ? Violet : Muted);
        var parts = new List<Shape> { new Polyline { Points = new PointCollection(points), Stroke = Brush(color, lifeline ? (byte)0x66 : (byte)0xCC), StrokeThickness = lifeline ? 1 : edge.Working ? 2.6 : 1.4,
            StrokeDashArray = lifeline ? [3, 4] : edge.Style == "answer" ? [6, 3] : null } };
        if (!lifeline)
        {
            var end = points[^1]; var along = end - points[^2]; if (along.Length > 0) along.Normalize(); var across = new Vector(-along.Y, along.X);
            parts.Add(new Polygon { Points = [end, end - along * 9 + across * 4.5, end - along * 9 - across * 4.5], Fill = Brush(color) });
        }
        foreach (var part in parts) { part.IsHitTestVisible = false; if (edge.Working) Blink(part); canvas.Children.Add(part); }
        var signs = string.Concat(Signs(edge.Working, false, edge.Marks).Select(sign => sign.Symbol));
        var text = (signs.Length > 0 ? signs + " " : "") + edge.Label;
        if (text.Length == 0) return;
        var from = points[(points.Count - 1) / 2]; var to = points[(points.Count - 1) / 2 + 1];
        var label = new Border { Child = Text(text, 11, Ink), Background = Brush(Colors.White, 0xE6), CornerRadius = new CornerRadius(4), Padding = new Thickness(3, 0, 3, 0), IsHitTestVisible = false };
        label.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
        // Above a level line: a long label centred on it hides the line and its arrow head.
        var top = from.Y == to.Y ? from.Y - label.DesiredSize.Height - 1 : (from.Y + to.Y - label.DesiredSize.Height) / 2;
        Canvas.SetLeft(label, (from.X + to.X - label.DesiredSize.Width) / 2); Canvas.SetTop(label, top); canvas.Children.Add(label);
    }

    // The list of the part pressed; without one, what touches the whole module (diagram.related and diagram.tasks).
    private void RenderSide(Diagram? diagram)
    {
        var node = diagram?.Nodes.FirstOrDefault(node => node.Id == selected);
        if (node is null) selected = null;
        var related = node?.Related ?? diagram?.Related ?? [];
        var tasks = node?.Tasks ?? diagram?.Tasks ?? [];
        if (node is null && related.Length == 0 && tasks.Length == 0) { side.Visibility = Visibility.Collapsed; side.Child = null; return; }
        var list = new StackPanel();
        var head = new DockPanel();
        if (node is not null)
        {
            var close = Action("", ""); close.Content = Icon("\uE711", 12, Muted); close.Padding = new Thickness(8); close.Margin = new Thickness(8, 0, 0, 0); DockPanel.SetDock(close, Dock.Right); close.Click += (_, _) => { selected = null; Render(); };
            System.Windows.Automation.AutomationProperties.SetName(close, AppStrings.LatticeDiagram_CloseList); System.Windows.Automation.AutomationProperties.SetAutomationId(close, "lattice-diagram-list-close"); head.Children.Add(close);
        }
        head.Children.Add(Text(node?.Title ?? AppStrings.LatticeDiagram_WholeDiagram, 15, Ink, FontWeights.Bold, TextWrapping.Wrap));
        list.Children.Add(head);
        if (related.Length > 0)
        {
            list.Children.Add(Section(AppStrings.LatticeDiagram_Related));
            foreach (var item in related)
            {
                var signs = Signs(item.Working, item.Focus, item.Marks).ToList();
                var text = Text((signs.Count > 0 ? string.Concat(signs.Select(sign => sign.Symbol)) + " " : "") + item.Title, 13.5, Tint(item.Marks) ?? Ink, FontWeights.SemiBold, TextWrapping.Wrap);
                var button = Item(text, string.Join(", ", signs.Select(sign => sign.Word).Prepend(item.Title)), "lattice-diagram-related"); var id = item.Id; button.Click += (_, _) => Open(id);
                list.Children.Add(button);
            }
        }
        if (tasks.Length > 0)
        {
            list.Children.Add(Section(AppStrings.LatticeDiagram_Tasks));
            foreach (var task in tasks)
            {
                var person = actions.Person(task); var info = LatticeChart.StateInfo(task.State); var title = task.Title ?? task.Id;
                var lines = new StackPanel { Children = { Text(title, 13.5, Ink, FontWeights.SemiBold, TextWrapping.Wrap), Text(AppStrings.LatticeWindow_Links_2(LatticeChart.NameOf(person), info.Badge), 11.5, Muted) } };
                var face = new LatticeAvatar(person, 24, actions.Avatar) { Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Top };
                var dock = new DockPanel(); DockPanel.SetDock(face, Dock.Left); dock.Children.Add(face); dock.Children.Add(lines);
                var button = Item(dock, AppStrings.LatticeWindow_Links_3(title, info.Badge, LatticeChart.NameOf(person)), "lattice-diagram-task"); var id = task.Id; button.Click += (_, _) => actions.OpenTask(id);
                list.Children.Add(button);
            }
        }
        if (related.Length == 0 && tasks.Length == 0) { var none = Text(AppStrings.LatticeDiagram_NoItems, 13, Muted, null, TextWrapping.Wrap); none.Margin = new Thickness(0, 12, 0, 0); list.Children.Add(none); }
        side.Child = Glass(new ScrollViewer { Content = list, VerticalScrollBarVisibility = ScrollBarVisibility.Auto }, 16, new Thickness(12), 0xF2);
        System.Windows.Automation.AutomationProperties.SetAutomationId(side.Child, "lattice-diagram-list");
        side.Visibility = Visibility.Visible;
    }
    private static TextBlock Section(string text) { var label = Text(text, 12, Muted, FontWeights.SemiBold); label.Margin = new Thickness(0, 14, 0, 6); return label; }
    private static Button Item(UIElement content, string name, string id)
    {
        var button = Plain(new Border { Child = content, CornerRadius = new CornerRadius(10), Padding = new Thickness(10, 7, 10, 7), Background = Brush(Muted, 0x12), BorderBrush = Brush(LatticeLook.Line), BorderThickness = new Thickness(1) }, name);
        button.Margin = new Thickness(0, 0, 0, 6); button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        System.Windows.Automation.AutomationProperties.SetAutomationId(button, id);
        return button;
    }

    private void RenderLegend(Diagram? diagram)
    {
        legend.Children.Clear();
        if (diagram is null) return;
        var signs = Signs(true, Trail.Task is not null, ["removed", "changed", "planned"]);
        foreach (var (symbol, word) in signs)
        {
            var color = symbol switch { "✕" => Orange, "◆" => Red, "◇" => Blue, "▶" => Violet, _ => Ink };
            var item = Row(Text(symbol, 13, color, FontWeights.Bold), Spaced(Text(word, 12, Muted), 5)); item.Margin = new Thickness(0, 0, 16, 0); legend.Children.Add(item);
        }
    }
}
