using Avalonia;
using Avalonia.Animation;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Shapes;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using BellTeam.Core;
using static BellTeam.Linux.LatticeLook;

namespace BellTeam.Linux;

/// <summary>
/// The 図面 tab (diagram-view app-contract.md): one server-laid-out diagram at a time, with pan and zoom. It holds one stream only while it is on screen and the chart runs;
/// the way back (DiagramTrail) belongs to the chart, so leaving the tab keeps the path.
/// </summary>
internal sealed class LatticeDiagramView : Grid
{
    private static readonly Color Blue = Color.FromRgb(0x1F, 0x6F, 0xD0), Crimson = Color.FromRgb(0xC0, 0x28, 0x28), Tangerine = Color.FromRgb(0xC9, 0x66, 0x00);
    private readonly Func<string?, string?, (DiagramViewFeed.Opener Open, CancellationToken Connection)?> stream;
    private readonly Action<string> openTask;
    private readonly Action leave;
    private readonly StackPanel header = new() { Margin = new Thickness(8, 0, 8, 6), Spacing = 6 };
    private readonly Canvas surface = new() { HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Top, RenderTransformOrigin = RelativePoint.TopLeft };
    private readonly Border viewport;
    private readonly ContentControl message = new();
    private readonly ContentControl sheet = new() { HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Bottom };
    private readonly Dictionary<string, Button> nodes = [];
    private readonly List<Shape> blinking = [];
    private readonly DispatcherTimer blink;
    private DiagramViewFeed? feed;
    private CancellationTokenSource? run;
    private string? listed;   // the part whose list is open; "" = the diagram's own list
    private string? drawnDiagram;
    private readonly HashSet<DiagramLevel> whole = [];   // levels where 全体を表示 was asked: they stay fitted
    private const double ReadableScale = .65;
    private (double Scale, double X, double Y) shown = (1, 0, 0);
    private double pinchStart;
    private Point? drag;
    private bool dragged;

    public DiagramTrail Trail { get; private set; } = new();
    internal DiagramViewFeed? Feed => feed;
    /// <summary>Who a task row names: the chart's owner rule, resolved by the chart that holds the card.</summary>
    internal Func<DiagramTask, string> Who { get; set; } = task => task.Producer ?? task.Lane ?? "";

    public LatticeDiagramView(Func<string?, string?, (DiagramViewFeed.Opener, CancellationToken)?> stream, Action<string> openTask, Action leave)
    {
        this.stream = stream; this.openTask = openTask; this.leave = leave;
        RowDefinitions = new RowDefinitions("Auto,*");
        viewport = new Border { Child = surface, ClipToBounds = true, Background = Brush(Colors.White, 0x80), CornerRadius = new CornerRadius(16) };
        AutomationProperties.SetAutomationId(viewport, "lattice-diagram");
        var stage = new Grid { Children = { viewport, message, sheet } };
        SetRow(stage, 1); Children.Add(header); Children.Add(stage);
        viewport.GestureRecognizers.Add(new PinchGestureRecognizer());
        viewport.Pinch += (_, e) =>
        {
            Hold();
            if (pinchStart == 0) pinchStart = Trail.Current.Scale;
            Zoom(pinchStart * e.Scale, new Point(e.ScaleOrigin.X, e.ScaleOrigin.Y)); e.Handled = true;
        };
        viewport.PinchEnded += (_, _) => pinchStart = 0;
        viewport.PointerWheelChanged += (_, e) => { Hold(); Zoom(Trail.Current.Scale * Math.Pow(1.15, e.Delta.Y), e.GetPosition(viewport)); e.Handled = true; };
        // Tunnel: a drag may start on a box; it becomes a pan only past a few pixels, so a tap still opens the box.
        viewport.AddHandler(PointerPressedEvent, (_, e) => { drag = e.GetPosition(viewport); dragged = false; }, Avalonia.Interactivity.RoutingStrategies.Tunnel, true);
        viewport.AddHandler(PointerMovedEvent, (_, e) =>
        {
            if (drag is not { } from || pinchStart != 0) return;
            var at = e.GetPosition(viewport);
            if (!dragged && Math.Abs(at.X - from.X) + Math.Abs(at.Y - from.Y) < 8) return;
            if (!dragged) { dragged = true; Hold(); e.Pointer.Capture(viewport); }
            var level = Trail.Current; level.X += at.X - from.X; level.Y += at.Y - from.Y; drag = at; Place(); e.Handled = true;
        }, Avalonia.Interactivity.RoutingStrategies.Tunnel, true);
        viewport.AddHandler(PointerReleasedEvent, (_, _) => drag = null, Avalonia.Interactivity.RoutingStrategies.Tunnel, true);
        viewport.SizeChanged += (_, _) => { if (Trail.Current.Scale == 0) Place(); };
        blink = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(200) };
        blink.Tick += (_, _) => Blink();
        // Out of the tree = hidden: no stream, no blinking.
        DetachedFromVisualTree += (_, _) => Stop();
    }

    // MARK: stream and way back

    /// <summary>A visit from 「図面で見る」, or the return to the path the tab had before.</summary>
    public void Use(DiagramTrail trail) { if (ReferenceEquals(Trail, trail)) return; Stop(); Trail = trail; Forget(); }
    private void Forget() { feed = null; listed = null; drawnDiagram = null; nodes.Clear(); surface.Children.Clear(); blinking.Clear(); }
    public void Start()
    {
        if (run is not null || stream(Trail.Current.Diagram, Trail.Task) is not { } source) { Draw(); return; }
        var current = feed ??= Create();
        run = CancellationTokenSource.CreateLinkedTokenSource(source.Connection);
        _ = current.RunAsync(source.Open, run.Token);
        Draw();
    }
    private DiagramViewFeed Create()
    {
        var created = new DiagramViewFeed();
        created.Changed += () => { if (ReferenceEquals(feed, created)) Changed(); };
        return created;
    }
    public void Stop() { run?.Cancel(); run = null; blink.Stop(); }
    private void Restart() { Stop(); Forget(); Start(); }
    private void Open(string diagram) { Trail.Open(diagram); Restart(); }
    /// <summary>Back, Esc and the phone's back key: the list, then one level up, then (on a visit from a task) to its 詳細.</summary>
    public bool GoBack()
    {
        if (listed is not null) { listed = null; DrawSheet(); return true; }
        if (Trail.Back()) { Restart(); return true; }
        if (Trail.Task is null) return false;
        leave(); return true;
    }
    private void Changed()
    {
        if (!Dispatcher.UIThread.CheckAccess()) { Dispatcher.UIThread.Post(Changed); return; }
        if (feed?.Connection == DiagramConnection.Gone && Trail.Back()) { Restart(); return; }
        Draw();
    }

    // MARK: drawing

    internal void Draw()
    {
        var snapshot = feed?.Snapshot; var connection = feed?.Connection ?? DiagramConnection.Connecting;
        var diagram = snapshot?.Status == "ready" && connection is not (DiagramConnection.Gone or DiagramConnection.NotFound) ? snapshot.Diagram : null;
        if (diagram is not null) Trail.Current.Title = diagram.Title;
        DrawHeader(snapshot, diagram);
        message.Content = diagram is null ? Replaced(snapshot, connection) : null;
        viewport.IsVisible = diagram is not null;
        if (diagram is null) { blink.Stop(); listed = null; sheet.Content = null; return; }
        DrawDiagram(diagram);
        DrawSheet();
    }

    private Control Replaced(DiagramSnapshot? snapshot, DiagramConnection connection)
    {
        Control Say(string text, string? next, bool retry = false) => LatticeWindow.Notice(text, next, retry ? (LinuxStrings.Diagram_Retry, Restart) : null);
        return (connection, snapshot?.Status) switch
        {
            (DiagramConnection.Unavailable, _) => Say(LinuxStrings.Diagram_Unavailable, LinuxStrings.Diagram_UnavailableNext, true),
            (DiagramConnection.NotFound, _) => Say(LatticeChart.NotFound, null),
            (DiagramConnection.Login, _) => Say(LatticeChart.LoginRequired, null),
            (DiagramConnection.Gone, _) or (_, "empty") => Say(LinuxStrings.Diagram_Empty, LinuxStrings.Diagram_EmptyNext),
            (_, "building") => Say(LinuxStrings.Diagram_Building, LinuxStrings.Diagram_BuildingNext),
            (_, "failed") => Say(LinuxStrings.Diagram_Failed, LinuxStrings.Diagram_FailedNext, true),
            (DiagramConnection.Reconnecting, _) => Say(LatticeChart.Reconnecting, null),
            _ => Say(LinuxStrings.FeatureEditor_InitializeAsync_1, null)
        };
    }

    private void DrawHeader(DiagramSnapshot? snapshot, Diagram? diagram)
    {
        header.Children.Clear();
        var line = new WrapPanel { ItemSpacing = 8, LineSpacing = 6 };
        var previous = Trail.Previous;
        if (previous is not null || Trail.Task is not null)
        {
            var label = previous is null ? LinuxStrings.Diagram_BackToTask : LinuxStrings.Diagram_Back(previous.Title ?? "");
            var back = Action(label, LatticeLook.BackGlyph); back.Click += (_, _) => { listed = null; GoBack(); };
            AutomationProperties.SetAutomationId(back, "lattice-diagram-back"); line.Children.Add(back);
        }
        foreach (var above in snapshot?.Path ?? [])
        {
            var crumb = Action((above.Title ?? "") + " ›"); var id = above.Id; crumb.Click += (_, _) => Open(id);
            AutomationProperties.SetAutomationId(crumb, "lattice-diagram-path"); line.Children.Add(crumb);
        }
        if (diagram is not null)
        {
            var title = Text(diagram.Title, 16, Ink, FontWeight.Bold); AutomationProperties.SetAutomationId(title, "lattice-diagram-title"); line.Children.Add(title);
            if (diagram.Related.Length + diagram.Tasks.Length > 0) { var list = Action(LinuxStrings.Diagram_List); list.Click += (_, _) => { listed = ""; DrawSheet(); }; AutomationProperties.SetAutomationId(list, "lattice-diagram-list"); line.Children.Add(list); }
            var fit = Action(LinuxStrings.Diagram_Fit); fit.Click += (_, _) => { whole.Add(Trail.Current); Trail.Current.Scale = 0; Place(); }; AutomationProperties.SetAutomationId(fit, "lattice-diagram-fit"); line.Children.Add(fit);
        }
        header.Children.Add(line);
        if (diagram is null) return;
        var legend = new WrapPanel { ItemSpacing = 12, LineSpacing = 4 };
        void Key(Color color, string text) => legend.Children.Add(Text(text, 12, color, FontWeight.SemiBold));
        Key(Violet, "▶ " + LinuxStrings.Diagram_Working); Key(Blue, "◇ " + LinuxStrings.Diagram_Planned); Key(Crimson, "◆ " + LinuxStrings.Diagram_Changed); Key(Tangerine, "✕ " + LinuxStrings.Diagram_Removed);
        if (Trail.Task is not null) Key(Ink, "★ " + LinuxStrings.Diagram_Focus);
        header.Children.Add(legend);
        void Note(string text) { var note = Text(text, 12.5, Muted, wrap: true); AutomationProperties.SetAutomationId(note, "lattice-diagram-note"); header.Children.Add(note); }
        if (feed?.Connection is DiagramConnection.Reconnecting) Note(LatticeChart.Reconnecting);
        if (snapshot!.Degraded.Length > 0) Note(LinuxStrings.Diagram_Degraded);
        if (Trail is { Task: not null, Previous: null } && diagram.Kind == "index" && !diagram.Nodes.Any(node => node.Focus)) Note(LinuxStrings.Diagram_TaskNotDrawn);
    }

    private static Color? Tone(string? mark) => mark switch { "removed" => Tangerine, "changed" => Crimson, "planned" => Blue, _ => null };
    private static string Symbols(IReadOnlyList<string> marks, bool working, bool focus)
        => string.Concat(focus ? "★" : "", working ? "▶" : "", marks.Contains("planned") ? "◇" : "", marks.Contains("changed") ? "◆" : "", marks.Contains("removed") ? "✕" : "");
    private static string Marked(string title, IReadOnlyList<string> marks, bool working, bool focus)
        => Symbols(marks, working, focus) is { Length: > 0 } symbols ? symbols + " " + title : title;
    private static string Spoken(IEnumerable<string?> first, IReadOnlyList<string> marks, bool working, bool focus) => string.Join(", ", first.Concat(
    [
        focus ? LinuxStrings.Diagram_Focus : null, working ? LinuxStrings.Diagram_Working : null, marks.Contains("planned") ? LinuxStrings.Diagram_Planned : null,
        marks.Contains("changed") ? LinuxStrings.Diagram_Changed : null, marks.Contains("removed") ? LinuxStrings.Diagram_Removed : null
    ]).Where(word => word is { Length: > 0 }));

    private void DrawDiagram(Diagram diagram)
    {
        var same = drawnDiagram == diagram.Id; drawnDiagram = diagram.Id;
        surface.Width = diagram.Width; surface.Height = diagram.Height;
        surface.Children.Clear(); blinking.Clear();
        if (!same) nodes.Clear();
        foreach (var node in diagram.Nodes) if (node.Kind == "group") Put(node);
        // Labels last, so that no later line runs across one.
        foreach (var label in diagram.Edges.Select(Put).ToList()) if (label is not null) surface.Children.Add(label);
        foreach (var node in diagram.Nodes) if (node.Kind != "group") Put(node);
        foreach (var gone in nodes.Keys.Except(diagram.Nodes.Select(node => node.Id)).ToList()) nodes.Remove(gone);
        Place();
        // Reduced motion: the thick outline stays still.
        if (blinking.Count > 0 && !SystemMotion.Reduced() && LatticeLook.Motion) { blink.Start(); Blink(); } else blink.Stop();
    }
    // Every box reads the same device clock, so all blink in one phase.
    private void Blink()
    {
        var on = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() % 1200 < 600;
        foreach (var shape in blinking) shape.Opacity = on ? 1 : .2;
    }

    private void Put(DiagramNode node)
    {
        var fill = Tone(DiagramView.Fill(node.Marks));
        var round = node.Kind is "state" or "final" or "any" ? Math.Min(node.H / 2, 22) : node.Kind == "group" ? 14 : 8;
        var box = new Rectangle { RadiusX = round, RadiusY = round,
            Fill = fill is { } tint ? Brush(tint, 0x2E) : node.Kind == "group" ? Brush(Muted, 0x0F) : Brush(Colors.White),
            Stroke = Brush(node.Focus ? Ink : fill ?? Muted), StrokeThickness = node.Focus ? 5 : node.Initial ? 3 : 1.4 };
        if (node.Kind is "external" or "port" or "group") box.StrokeDashArray = [4, 3];
        var face = new Grid { Width = node.W, Height = node.H, Children = { box } };
        if (node.Kind == "final") face.Children.Add(new Rectangle { Margin = new Thickness(4), RadiusX = round, RadiusY = round, Stroke = Brush(fill ?? Muted), StrokeThickness = 1 });
        if (node.Working)
        {
            var ring = new Rectangle { Margin = new Thickness(4), RadiusX = Math.Max(0, round - 4), RadiusY = Math.Max(0, round - 4), Stroke = Brush(fill ?? Violet), StrokeThickness = 4 };
            face.Children.Add(ring); blinking.Add(ring);
        }
        var title = node.Kind == "any" ? LinuxStrings.Diagram_Any : node.Title;
        var words = new StackPanel { Margin = new Thickness(8, 4), VerticalAlignment = node.Kind == "group" ? VerticalAlignment.Top : VerticalAlignment.Center };
        void Say(string text, double size, Color color, FontWeight weight)
        {
            var block = Text(text, size, color, weight, wrap: true);
            block.TextAlignment = TextAlignment.Center; block.TextTrimming = TextTrimming.CharacterEllipsis; block.MaxLines = 2; words.Children.Add(block);
        }
        Say(Marked(title, node.Marks, node.Working, node.Focus), 14, Ink, FontWeight.SemiBold);
        if (node.Note is { Length: > 0 } && node.Kind != "group") Say(node.Note, 11.5, Muted, FontWeight.Normal);
        face.Children.Add(words);
        if (!nodes.TryGetValue(node.Id, out var button))
        {
            nodes[node.Id] = button = Plain(face, "");
            var id = node.Id; button.Click += (_, _) => Tap(id);
            AutomationProperties.SetAutomationId(button, "lattice-diagram-node");
            Canvas.SetLeft(button, node.X); Canvas.SetTop(button, node.Y);
            // A part that moves slides from its old place.
            if (!SystemMotion.Reduced() && LatticeLook.Motion) button.Transitions = [new DoubleTransition { Property = Canvas.LeftProperty, Duration = TimeSpan.FromMilliseconds(300) }, new DoubleTransition { Property = Canvas.TopProperty, Duration = TimeSpan.FromMilliseconds(300) }];
        }
        button.Content = face;
        AutomationProperties.SetName(button, Spoken([title, node.Note, node.Initial ? LinuxStrings.Diagram_Initial : null], node.Marks, node.Working, node.Focus));
        surface.Children.Add(button);
        Canvas.SetLeft(button, node.X); Canvas.SetTop(button, node.Y);
    }

    /// <summary>Draws the line and its head; returns the placed label for the caller to draw above all lines.</summary>
    private Control? Put(DiagramEdge edge)
    {
        var points = edge.Points.Where(point => point.Length >= 2).Select(point => new Point(point[0], point[1])).ToList();
        if (points.Count < 2) return null;
        var color = Tone(DiagramView.Fill(edge.Marks)) ?? Muted;
        var line = new Polyline { Points = points, Stroke = Brush(color), StrokeThickness = edge.Style == "lifeline" ? 1 : edge.Working ? 3 : 1.6 };
        if (edge.Style == "answer") line.StrokeDashArray = [6, 4];
        if (edge.Style == "lifeline") line.StrokeDashArray = [3, 4];
        surface.Children.Add(line);
        if (edge.Working) blinking.Add(line);
        if (edge.Style != "lifeline")
        {
            var end = points[^1]; var from = points[^2]; var angle = Math.Atan2(end.Y - from.Y, end.X - from.X);
            Point Wing(double turn) => new(end.X - 10 * Math.Cos(angle + turn), end.Y - 10 * Math.Sin(angle + turn));
            surface.Children.Add(new Polygon { Points = new List<Point> { end, Wing(.45), Wing(-.45) }, Fill = Brush(color) });
        }
        var text = Marked(edge.Label ?? "", edge.Marks, edge.Working, false).Trim();
        if (text.Length == 0) return null;
        // The middle of the middle segment.
        var a = points[(points.Count - 1) / 2]; var b = points[(points.Count - 1) / 2 + 1];
        // Ink on opaque white whatever the mark: small toned text is too faint over a tinted part; the line and the symbol carry the mark.
        var label = new Border { Child = Text(text, 11.5, Ink, FontWeight.SemiBold), Background = Brush(Colors.White), CornerRadius = new CornerRadius(4), Padding = new Thickness(4, 1) };
        AutomationProperties.SetName(label, Spoken([edge.Label], edge.Marks, edge.Working, false));
        label.Measure(Size.Infinity);
        // Above a level line: a long label centred on it hides the line and its arrow head.
        Canvas.SetLeft(label, (a.X + b.X - label.DesiredSize.Width) / 2);
        // By its bottom edge: measured outside the tree, the label is shorter than it is drawn.
        if (a.Y == b.Y) Canvas.SetBottom(label, surface.Height - a.Y + 1);
        else Canvas.SetTop(label, (a.Y + b.Y - label.DesiredSize.Height) / 2);
        return label;
    }

    private void Tap(string id)
    {
        if (dragged || feed?.Snapshot?.Diagram?.Nodes.FirstOrDefault(node => node.Id == id) is not { } node) return;
        if (node.Opens is { } opens) Open(opens);
        else if (node.Related.Length + node.Tasks.Length > 0 || node.Kind == "part") { listed = id; DrawSheet(); }
    }

    private void DrawSheet()
    {
        var diagram = feed?.Snapshot?.Diagram;
        var node = diagram?.Nodes.FirstOrDefault(item => item.Id == listed);
        if (listed is null || diagram is null || (listed.Length > 0 && node is null)) { listed = null; sheet.Content = null; return; }
        var related = node?.Related ?? diagram.Related; var tasks = node?.Tasks ?? diagram.Tasks;
        var body = new StackPanel { Spacing = 6 };
        var head = new DockPanel();
        var close = Action(""); close.Content = CloseIcon(14, Violet); AutomationProperties.SetName(close, LinuxStrings.LatticeWindow_ShowDetail_1); DockPanel.SetDock(close, Dock.Right); close.Click += (_, _) => { listed = null; DrawSheet(); }; head.Children.Add(close);
        head.Children.Add(Text(node?.Title ?? diagram.Title, 16, Ink, FontWeight.Bold, wrap: true));
        body.Children.Add(head);
        void Row_(string title, string detail, string name, string automationId, Action open)
        {
            var lines = new StackPanel { Children = { Text(title, 13.5, Ink, FontWeight.SemiBold, wrap: true) } };
            if (detail.Length > 0) lines.Children.Add(Text(detail, 11.5, Muted, wrap: true));
            var button = Plain(new Border { Child = lines, Padding = new Thickness(10, 8), CornerRadius = new CornerRadius(10), BorderBrush = Brush(LatticeLook.Line), BorderThickness = new Thickness(1), Background = Brush(Colors.White) }, name);
            button.HorizontalAlignment = HorizontalAlignment.Stretch; button.Click += (_, _) => open();
            AutomationProperties.SetAutomationId(button, automationId); body.Children.Add(button);
        }
        if (related.Length + tasks.Length == 0) body.Children.Add(Text(LinuxStrings.Diagram_NoItems, 13, Muted, wrap: true));
        if (related.Length > 0) body.Children.Add(Text(LinuxStrings.Diagram_Related, 12, Muted, FontWeight.SemiBold));
        foreach (var item in related)
        {
            var id = item.Id;
            Row_(Marked(item.Title, item.Marks, item.Working, item.Focus), "", Spoken([item.Title], item.Marks, item.Working, item.Focus), "lattice-diagram-related", () => { listed = null; Open(id); });
        }
        if (tasks.Length > 0) body.Children.Add(Text(LinuxStrings.Diagram_Tasks, 12, Muted, FontWeight.SemiBold));
        foreach (var task in tasks)
        {
            var id = task.Id; var detail = string.Join(" · ", new[] { Who(task), LatticeChart.StateInfo(task.State).Badge }.Where(part => part.Length > 0));
            Row_(task.Title ?? id, detail, string.Join(", ", task.Title ?? id, detail), "lattice-diagram-task", () => { listed = null; DrawSheet(); openTask(id); });
        }
        var narrow = Bounds.Width < 520;
        sheet.HorizontalAlignment = narrow ? HorizontalAlignment.Stretch : HorizontalAlignment.Right;
        var glass = Glass(new ScrollViewer { Content = body, HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled }, 18, new Thickness(14), 0xFF);
        glass.Margin = new Thickness(8); glass.Width = narrow ? double.NaN : 360; glass.MaxHeight = Math.Max(160, Bounds.Height * .7);
        AutomationProperties.SetAutomationId(glass, "lattice-diagram-sheet");
        sheet.Content = glass;
    }

    // MARK: pan and zoom

    private void Zoom(double scale, Point around)
    {
        var level = Trail.Current;
        if (level.Scale <= 0) return;
        // Zooming out always reaches the whole drawing.
        scale = Math.Clamp(scale, Math.Min(.1, FitScale(viewport.Bounds.Size, new Size(surface.Width, surface.Height))), 3);
        level.X = around.X - (around.X - level.X) * scale / level.Scale; level.Y = around.Y - (around.Y - level.Y) * scale / level.Scale;
        level.Scale = scale; Place();
    }
    /// <summary>The first move of a fitted drawing starts from what is on screen.</summary>
    private void Hold() { var level = Trail.Current; if (level.Scale == 0) (level.Scale, level.X, level.Y) = shown; }
    private static double FitScale(Size view, Size drawing) => Math.Min(1, Math.Min((view.Width - 16) / drawing.Width, (view.Height - 16) / drawing.Height));
    /// <summary>Where a drawing too large to read when fitted opens: at a readable scale, on the task's part if there is one, else at its top left. null: fitting it is readable.</summary>
    internal static (double Scale, double X, double Y)? Opening(Size view, Size drawing, Rect? focus)
    {
        if (FitScale(view, drawing) >= ReadableScale) return null;
        double At(double space, double length, double? middle)
            => length <= space - 16 ? (space - length) / 2 : Math.Clamp(middle is { } point ? space / 2 - point : 8, space - 8 - length, 8);
        return (ReadableScale, At(view.Width, drawing.Width * ReadableScale, focus?.Center.X * ReadableScale),
            At(view.Height, drawing.Height * ReadableScale, focus?.Center.Y * ReadableScale));
    }
    // Scale 0 = not moved yet: fitted, and fitted again after a resize.
    private void Place()
    {
        var level = Trail.Current; var size = viewport.Bounds.Size;
        if (size.Width <= 16 || size.Height <= 16 || surface.Width is not > 0 || surface.Height is not > 0) return;
        if (level.Scale == 0)
        {
            var drawing = new Size(surface.Width, surface.Height);
            var focus = feed?.Snapshot?.Diagram?.Nodes.Where(node => node.Focus).OrderBy(node => node.Kind == "group").FirstOrDefault();
            if (!whole.Contains(level) && Opening(size, drawing, focus is null ? null : new Rect(focus.X, focus.Y, focus.W, focus.H)) is { } opening)
                (level.Scale, level.X, level.Y) = opening;
            else
            {
                var fit = FitScale(size, drawing);
                Transform(fit, (size.Width - surface.Width * fit) / 2, (size.Height - surface.Height * fit) / 2);
                return;
            }
        }
        // Part of the drawing always stays in sight.
        level.X = Math.Clamp(level.X, Math.Min(40 - surface.Width * level.Scale, size.Width - 40), size.Width - 40);
        level.Y = Math.Clamp(level.Y, Math.Min(40 - surface.Height * level.Scale, size.Height - 40), size.Height - 40);
        Transform(level.Scale, level.X, level.Y);
    }
    private void Transform(double scale, double x, double y)
    {
        shown = (scale, x, y);
        surface.RenderTransform = new MatrixTransform(Matrix.CreateScale(scale, scale) * Matrix.CreateTranslation(x, y));
    }
}
