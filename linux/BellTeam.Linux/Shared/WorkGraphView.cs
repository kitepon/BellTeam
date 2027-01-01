using System.Globalization;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Automation.Peers;
using Avalonia.Automation.Provider;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;
using static BellTeam.Core.WorkGraphSimulation;

namespace BellTeam.Linux;

internal readonly record struct WorkGraphItem(bool IsMember, string Id);

/// <summary>
/// 相関図: one element drawn at the pace of its clock while it runs (docs/architecture/modules/work-graph/behavior-spec.md). Port of the Mac WorkGraphView:
/// edges, blocked chips, nodes, unblocked chips, then the chip being pointed at. State lives in <see cref="Model"/>, never here.
/// </summary>
public sealed class WorkGraphCanvas : Control
{
    private const double BaseSide = 64;      // Mac window drawing
    private const double FramePeriod = 1.0 / 30, WorkingPeriod = 1.0 / 15;

    public WorkGraphModel Model { get; }
    internal Action<string>? OpenMember { get; set; }
    /// <summary>Raised when the notice or the pill text changes; the window shows them as text elements.</summary>
    internal event Action? StatusChanged;
    public bool Running => cancel is not null;

    private readonly Func<string, string, Task<Bitmap>>? loadAvatar;
    private readonly Dictionary<string, AvatarSlot> avatars = [];
    private readonly Dictionary<(string, bool, double), (FormattedText Text, Geometry? Halo)> names = [];
    private readonly DispatcherTimer ticker = new();
    private WorkGraphClock drawnClock; // of the last frame; a still frame is drawn without flow dots
    /// <summary>The clock that is running now; Still after Stop.</summary>
    internal WorkGraphClock Pace { get; private set; } = WorkGraphClock.Still;
    private Dictionary<string, Shape> shapes = [];
    private CancellationTokenSource? cancel;
    private GraphPoint? hover;
    private WorkGraphPress? press;
    private double frameNow, lastFrame, emptyAlpha;
    private string? fault;
    private (string? Notice, string? Pill) status;

    public WorkGraphCanvas(Func<string, string, Task<Bitmap>>? loadAvatar = null, Func<double>? clock = null)
    {
        this.loadAvatar = loadAvatar;
        Model = clock is null ? new WorkGraphModel(Measure) { BaseSide = BaseSide } : new WorkGraphModel(Measure) { BaseSide = BaseSide, Clock = clock };
        double Measure(string name) => WorkGraphText.NameWidth(name);
        ClipToBounds = true; Focusable = true; KeyboardNavigation.SetTabNavigation(this, KeyboardNavigationMode.Contained);
        AutomationProperties.SetAutomationId(this, "work-graph");
        // 30 frames a second are smooth enough; every display frame cost the Mac 94 % of a core.
        ticker.Tick += (_, _) => { var now = Model.Clock(); if (now - lastFrame >= FramePeriod - 0.002) Frame(now); };
        DetachedFromVisualTree += (_, _) => Stop();
        Model.Changed += Wake;
    }

    // MARK: Running

    /// <summary>Opens the stream and starts drawing frames. <paramref name="connection"/> ends the run when the connection it belongs to is replaced.</summary>
    public void Run(WorkGraphStreamOpener opener, CancellationToken connection = default)
    {
        if (cancel is not null) return;
        var source = cancel = CancellationTokenSource.CreateLinkedTokenSource(connection);
        fault = null; lastFrame = 0;
        SystemMotion.Changed += OnMotionSetting;
        SetPace(WorkGraphClock.Moving);
        _ = RunAsync(opener, source);
    }

    private async Task RunAsync(WorkGraphStreamOpener opener, CancellationTokenSource source)
    {
        try { await Model.RunAsync(opener, source.Token); }
        catch (OperationCanceledException) when (source.IsCancellationRequested) { }
        // A bug in the model is shown, not swallowed: the stream is not retried.
        catch (Exception error) { fault = LinuxStrings.WorkGraphView_RunAsync_1(error.Message); }
        finally
        {
            if (ReferenceEquals(cancel, source)) { cancel = null; EndClock(); }
            source.Dispose();
            // The last state (a sign-in is needed, the server is old) is drawn once; no more frames follow.
            UpdateStatus(); InvalidateVisual();
        }
    }

    /// <summary>Closes the stream and stops drawing (window closed or minimized). Run starts again with a new snapshot that is diffed against the drawn graph.</summary>
    public void Stop()
    {
        hover = null; press = null;
        if (cancel is not { } source) return;
        cancel = null;
        EndClock();
        source.Cancel();
    }

    // MARK: Clock (behavior-spec.md "Clock and frame rate")

    private void SetPace(WorkGraphClock next)
    {
        if (next == Pace) return;
        Pace = next;
        ticker.Stop();
        if (next == WorkGraphClock.Still) return;
        ticker.Interval = TimeSpan.FromSeconds(next == WorkGraphClock.Moving ? FramePeriod : WorkingPeriod);
        ticker.Start();
    }

    private void EndClock()
    {
        SystemMotion.Changed -= OnMotionSetting;
        SetPace(WorkGraphClock.Still);
    }

    /// <summary>Something changed what is drawn: draw the next frame, which picks the clock again.</summary>
    private void Wake()
    {
        if (Running) SetPace(WorkGraphClock.Moving); else InvalidateVisual();
    }

    private void OnMotionSetting() => Dispatcher.UIThread.Post(Wake);

    protected override void OnSizeChanged(SizeChangedEventArgs e) { base.OnSizeChanged(e); Wake(); }

    // MARK: Frame

    /// <summary>One frame: step the simulation, place the chips, and draw. Time is passed in so a seam can run the graph without waiting.</summary>
    internal void Frame(double now)
    {
        Model.ReduceMotion = SystemMotion.Reduced();
        if (Bounds.Width < 1 || Bounds.Height < 1) return;
        lastFrame = frameNow = now;        Model.Step(now, new GraphSize(Bounds.Width, Bounds.Height), default);
        var side = Model.Side(Math.Max(1, Model.LiveCount));
        shapes = [];
        foreach (var line in Model.Lines.Values.OrderBy(line => line.Edge.Id, StringComparer.Ordinal))
            if (ShapeOf(line, now, side) is { } shape) shapes[line.Edge.Id] = shape;
        var pointed = hover is { } at ? Model.HitTest(at, now) : null;
        var edge = pointed is { Kind: WorkGraphModel.HitKind.Chip or WorkGraphModel.HitKind.Edge } hit ? hit.Id : null;
        // Mouse: a line pointed at shows its waiting chip; a member pointed at shows its hidden name.
        Model.LayoutChips(shapes.Select(pair => new WorkGraphModel.EdgePath(pair.Key, pair.Value.Point)).ToList(),
            WorkGraphText.ChipSize, edge, now, edge, pointed is { Kind: WorkGraphModel.HitKind.Member } member ? member.Id : null);
        var emptyTarget = Model.IsEmpty && Model.Connection == WorkGraphConnection.Live ? 1 : 0;
        emptyAlpha = Math.Min(1, Math.Max(0, emptyAlpha + (emptyTarget == 1 ? 1 : -1) * FramePeriod / 0.3));
        // Decided after the chips are laid out, so a label that has just appeared still fades in.
        drawnClock = emptyAlpha != emptyTarget ? WorkGraphClock.Moving : Model.ClockState(now);
        InvalidateVisual();
        UpdateStatus();
        if (Running) SetPace(drawnClock);
    }

    private void UpdateStatus()
    {
        var next = Model.Connection switch
        {
            WorkGraphConnection.Unsupported => (LinuxStrings.WorkGraphView_UpdateStatus_1, (string?)null),
            WorkGraphConnection.Failed => (Model.FailedMessage, null),
            WorkGraphConnection.Reconnecting => (null, LinuxStrings.WorkGraphView_UpdateStatus_2),
            WorkGraphConnection.Unreadable => (null, LinuxStrings.WorkGraphView_UpdateStatus_3),
            WorkGraphConnection.Live when Model.Degraded => (null, LinuxStrings.WorkGraphView_UpdateStatus_4),
            _ => (null, null)
        };
        if (fault is not null) next = (fault, null);
        if (next == status) return;
        status = next; StatusChanged?.Invoke();
    }

    internal (string? Notice, string? Pill) Status => status;

    // MARK: Edge geometry

    private sealed record Shape(Func<double, GraphPoint> Point, double Length, bool Curved);

    /// <summary>The line between two members' borders; curved to the left of travel when the opposite request is also open (18 % of the length).</summary>
    private Shape? ShapeOf(WorkGraphModel.Line line, double now, double side)
    {
        if (!Model.Bodies.TryGetValue(line.Edge.From, out var a) || !Model.Bodies.TryGetValue(line.Edge.To, out var b)) return null;
        GraphPoint pa = Model.Appearance(a, now).Point, pb = Model.Appearance(b, now).Point;
        double dx = pb.X - pa.X, dy = pb.Y - pa.Y, distance = Math.Sqrt(dx * dx + dy * dy);
        if (!(distance > side)) return null;
        double ux = dx / distance, uy = dy / distance;
        var start = new GraphPoint(pa.X + ux * side / 2, pa.Y + uy * side / 2);
        var end = new GraphPoint(pb.X - ux * side / 2, pb.Y - uy * side / 2);
        var length = Math.Sqrt((end.X - start.X) * (end.X - start.X) + (end.Y - start.Y) * (end.Y - start.Y));
        var reverse = Model.Lines.Values.Any(other => other.Edge.From == line.Edge.To && other.Edge.To == line.Edge.From && other.EndedAt is null);
        if (!reverse) return new(t => new(start.X + (end.X - start.X) * t, start.Y + (end.Y - start.Y) * t), length, false);
        var control = new GraphPoint((start.X + end.X) / 2 + uy * length * 0.18, (start.Y + end.Y) / 2 - ux * length * 0.18);
        return new(t => new((1 - t) * (1 - t) * start.X + 2 * (1 - t) * t * control.X + t * t * end.X, (1 - t) * (1 - t) * start.Y + 2 * (1 - t) * t * control.Y + t * t * end.Y), length, true);
    }

    private static Geometry Trimmed(Shape shape, double grow)
    {
        var geometry = new StreamGeometry();
        using (var context = geometry.Open())
        {
            var steps = shape.Curved ? 24 : 1;
            var first = shape.Point(0);
            context.BeginFigure(new Point(first.X, first.Y), false);
            for (var i = 1; i <= steps; i++) { var p = shape.Point(grow * i / steps); context.LineTo(new Point(p.X, p.Y)); }
            context.EndFigure(false);
        }
        return geometry;
    }

    // MARK: Colours and avatars

    private sealed class AvatarSlot { public Bitmap? Image; public Color? Tone; public bool Failed; }

    private AvatarSlot Slot(WorkGraphNode node)
    {
        var key = node.BotId + "|" + node.AvatarVersion;
        if (avatars.TryGetValue(key, out var slot)) return slot;
        slot = avatars[key] = new();
        if (!string.IsNullOrEmpty(node.AvatarVersion) && loadAvatar is not null) _ = LoadAvatarAsync(key, slot, node);
        return slot;
    }

    private async Task LoadAvatarAsync(string key, AvatarSlot slot, WorkGraphNode node)
    {
        try
        {
            var bitmap = await loadAvatar!(node.BotId, node.AvatarVersion!);
            slot.Image = bitmap; slot.Tone = WorkGraphColors.Representative(bitmap);
            // Posted: an already loaded picture completes inside Render, which must not invalidate.
            Dispatcher.UIThread.Post(Wake);
        }
        // The connection ended: the next frame asks again.
        catch (OperationCanceledException) { avatars.Remove(key); }
        // Shown as "!" on the tile, as the conversation list does.
        catch (Exception) { slot.Failed = true; Dispatcher.UIThread.Post(Wake); }
    }

    /// <summary>The requester's colour: the avatar picture's representative colour, else the node's colour (Mac AvatarTone).</summary>
    private Color Tone(string botId) =>
        Model.Bodies.TryGetValue(botId, out var body) ? Slot(body.Node).Tone ?? BellColors.Accent(botId, body.Node.Color) : BellColors.Accent("violet");

    // MARK: Drawing

    private static Rect R(GraphRect rect) => new(rect.X, rect.Y, Math.Max(0, rect.Width), Math.Max(0, rect.Height));
    private static Point P(GraphPoint point) => new(point.X, point.Y);
    private static readonly Dictionary<(Color, byte), IBrush> SolidCache = [];
    private static IBrush Solid(Color color, double alpha = 1)
    {
        var key = (color, (byte)Math.Round(alpha * 255));
        if (SolidCache.TryGetValue(key, out var known)) return known;
        if (SolidCache.Count > 256) SolidCache.Clear();
        return SolidCache[key] = new Avalonia.Media.Immutable.ImmutableSolidColorBrush(WorkGraphColors.Alpha(color, alpha));
    }

    private static Pen Stroke(Color color, double alpha, double width, double[] dash, bool round, double phase = 0)
    {
        // A dash is counted in pen widths; the spec counts points.
        var dashes = dash.Length == 0 ? null : new DashStyle(dash.Select(length => length / width), phase / width);
        return new Pen(Solid(color, alpha), width, dashes, round ? PenLineCap.Round : PenLineCap.Flat, PenLineJoin.Round);
    }

    public override void Render(DrawingContext context)
    {
        base.Render(context);
        // Transparent, so the whole area takes the pointer.
        context.DrawRectangle(Brushes.Transparent, null, new Rect(Bounds.Size));
        if (Model.Connection is WorkGraphConnection.Unsupported or WorkGraphConnection.Failed) return;
        var live = Model.Connection == WorkGraphConnection.Live;
        var now = frameNow;
        foreach (var line in Model.Lines.Values.OrderBy(line => line.Edge.Id, StringComparer.Ordinal))
            if (shapes.TryGetValue(line.Edge.Id, out var shape)) DrawEdge(context, line, shape, now, live);
        // A chip with no free place stays just above the lines and below members, names and the other chips (behavior-spec.md "Edges").
        DrawChips(context, Model.Chips.Blocked);
        foreach (var id in Model.Order) if (Model.Bodies.TryGetValue(id, out var body)) DrawNode(context, body, now, live);
        DrawChips(context, Model.Chips.Unblocked.Concat(Model.Chips.Above));
        if (emptyAlpha > 0) DrawEmpty(context);
    }

    /// <summary>A request's line: the requester's colour, a bright streak running from requester to receiver, an arrowhead at the receiver.</summary>
    private void DrawEdge(DrawingContext context, WorkGraphModel.Line line, Shape shape, double now, bool live)
    {
        var tone = Tone(line.Edge.From);
        Color wire = WorkGraphColors.Wire(tone), spark = WorkGraphColors.Spark(tone);
        var grow = 1 - Math.Pow(1 - Math.Min(Math.Max((now - line.StartedAt) / 0.35, 0), 1), 3);
        var fade = line.EndedAt is { } ended ? Math.Max(0, 1 - (now - ended) / EdgeEndSeconds) : 1;
        using var opacity = context.PushOpacity(fade * (line.Edge.Steered ? 0.75 : 1));
        // A fork edge is dashed (6 pt line, 4 pt gap); a round cap would fill the gaps of the wide cover, so a dashed line has flat ends.
        var dash = line.Edge.BaseDash; var round = dash.Length == 0;
        var drawn = Trimmed(shape, grow);
        context.DrawGeometry(null, Stroke(wire, 0.18, 7, dash, round), drawn);
        context.DrawGeometry(null, Stroke(wire, 0.9, 2.5, dash, round), drawn);
        if (grow < 1) return;
        var tip = shape.Point(1); var back = shape.Point(Math.Max(0, 1 - 11 / Math.Max(shape.Length, 1)));
        double ax = tip.X - back.X, ay = tip.Y - back.Y, al = Math.Max(Math.Sqrt(ax * ax + ay * ay), 0.001), ux = ax / al, uy = ay / al;
        var arrow = new StreamGeometry();
        using (var arrowContext = arrow.Open())
        {
            arrowContext.BeginFigure(P(tip), true);
            arrowContext.LineTo(new Point(tip.X - ux * 11 + uy * 5.5, tip.Y - uy * 11 - ux * 5.5));
            arrowContext.LineTo(new Point(tip.X - ux * 11 - uy * 5.5, tip.Y - uy * 11 + ux * 5.5));
            arrowContext.EndFigure(true);
        }
        context.DrawGeometry(Solid(wire), null, arrow);
        // The flow: two strokes of different widths run at 90 pt/s, no blur (it is too heavy every frame). Reduce Motion keeps only the arrow.
        if (live && drawnClock != WorkGraphClock.Still && !Model.ReduceMotion && line.EndedAt is null)
        {
            var phase = (((-(now - line.StartedAt - 0.35) * 90) % 46) + 46) % 46;
            var whole = Trimmed(shape, 1);
            context.DrawGeometry(null, Stroke(spark, 0.35, 5, [16, 30], true, phase), whole);
            context.DrawGeometry(null, Stroke(spark, 1, 1.8, [16, 30], true, phase), whole);
        }
    }

    private void DrawNode(DrawingContext context, WorkGraphModel.Body body, double now, bool live)
    {
        var look = Model.Appearance(body, now);
        var (avatar, nameFrame) = Model.Frames(body, now);
        var node = body.Node; var slot = Slot(node);
        Color Tint(Color color) => live ? color : WorkGraphColors.Dim(color);
        var accent = Tint(Tone(node.BotId));
        var ringTone = Tint(Tone(node.BotId)); // the ring follows the avatar's representative colour like the request lines (Mac AvatarTone), else node.Color
        using var all = context.PushOpacity(look.Opacity);
        if (node.Working)
        {
            var radius = avatar.Width / 2 + 5;
            var ring = new Rect(look.Point.X - radius, look.Point.Y - radius, radius * 2, radius * 2);
            var strength = Model.ReduceMotion || !live ? 0.8 : Blink(now, body.ActiveSince);
            // The glow is a wide faint stroke under the ring.
            context.DrawRectangle(null, Stroke(ringTone, strength * 0.22, 9, [], false), ring, radius * 0.62, radius * 0.62);
            context.DrawRectangle(null, Stroke(ringTone, strength, 3, [], false), ring, radius * 0.62, radius * 0.62);
        }
        // A linked member (it only receives requests) is drawn fainter.
        var tile = R(avatar); var corner = tile.Width * 0.31;
        var dimming = node.Working ? 1 : 0.55;
        // behavior-spec "Active clones": the same avatar once more behind, up and right, then a canvas outline so two flat tiles stay two.
        if (node.ActiveCloneCount >= 1)
        {
            using (context.PushOpacity(dimming * 0.7)) DrawTile(tile.Translate(new Vector(0.14 * tile.Width, -0.14 * tile.Width)));
            // Outside the dimming: an opaque underlay, so the back copy cannot show through a see-through front tile and the front looks as it does alone.
            context.DrawRectangle(WorkGraphText.Canvas, new Pen(WorkGraphText.Canvas, 2), tile.Inflate(1), corner + 1, corner + 1);
        }
        using (context.PushOpacity(dimming)) DrawTile(tile);
        if (IsFocused && FocusedMember == node.BotId)
        {
            var focus = new Rect(tile.X - 6, tile.Y - 6, tile.Width + 12, tile.Height + 12);
            context.DrawRectangle(null, new Pen(BellTheme.Violet, 2), focus, corner + 6, corner + 6);
        }
        if (!Model.NameHidden(body, now)) DrawName(context, node, nameFrame);
        // ×total from three seats on, centered on the front tile's bottom-right corner, over the name.
        if (node.ActiveCloneCount >= 2)
        {
            using var dim = context.PushOpacity(node.Working ? 1 : 0.55);
            var text = new FormattedText(CloneCount.Badge(node.ActiveCloneCount)!, CultureInfo.InvariantCulture, FlowDirection.LeftToRight, WorkGraphText.Letter, 11, Brushes.White);
            var width = Math.Max(text.Width + 10, text.Height + 2); var height = text.Height + 2;
            var capsule = new Rect(tile.Right - width / 2, tile.Bottom - height / 2, width, height);
            context.DrawRectangle(Solid(Tint(BellColors.Accent("violet"))), new Pen(WorkGraphText.Canvas, 1.5), capsule, height / 2, height / 2);
            context.DrawText(text, new Point(capsule.X + (width - text.Width) / 2, capsule.Y + 1));
        }

        void DrawTile(Rect tile)
        {
            using (context.PushClip(new RoundedRect(tile, corner)))
            {
                var gradient = new LinearGradientBrush { StartPoint = new RelativePoint(0, 0, RelativeUnit.Relative), EndPoint = new RelativePoint(1, 1, RelativeUnit.Relative), GradientStops = [new GradientStop(WorkGraphColors.Alpha(accent, 0.73), 0), new GradientStop(accent, 1)] };
                context.DrawRectangle(gradient, null, tile, corner, corner);
                if (slot.Image is { } picture)
                {
                    // DrawImage into the rounded clip: an ImageBrush on a rounded rectangle is drawn as a sliver by Skia on Android. UniformToFill: the centre crop of the source.
                    var scale = Math.Max(tile.Width / picture.Size.Width, tile.Height / picture.Size.Height);
                    var cropWidth = tile.Width / scale; var cropHeight = tile.Height / scale;
                    context.DrawImage(picture, new Rect((picture.Size.Width - cropWidth) / 2, (picture.Size.Height - cropHeight) / 2, cropWidth, cropHeight), tile);
                    if (!live) context.DrawRectangle(Solid(Color.FromRgb(0x80, 0x80, 0x80), 0.35), null, tile);
                }
                else
                {
                    var letter = new FormattedText(slot.Failed ? "!" : StringInfo.GetNextTextElement(node.Name), CultureInfo.GetCultureInfo("ja-JP"), FlowDirection.LeftToRight, WorkGraphText.Letter, tile.Width * 0.42, Brushes.White);
                    context.DrawText(letter, new Point(tile.X + (tile.Width - letter.Width) / 2, tile.Y + (tile.Height - letter.Height) / 2));                }
            }
            context.DrawRectangle(null, new Pen(Solid(Colors.White, 0.7), 1), new Rect(tile.X + 0.5, tile.Y + 0.5, Math.Max(0, tile.Width - 1), Math.Max(0, tile.Height - 1)), corner, corner);
        }
    }

    /// <summary>A name with a 3 pt halo in the canvas colour, so a line or chip below it cannot cut through the letters (behavior-spec.md "Clearance").</summary>
    private void DrawName(DrawingContext context, WorkGraphNode node, GraphRect frame)
    {
        var key = (node.Name, node.Working, Math.Round(frame.Width, 1));
        if (!names.TryGetValue(key, out var cached))
        {
            if (names.Count > 256) names.Clear();
            var text = WorkGraphText.Line(node.Name, WorkGraphText.Name, NameFontSize, node.Working ? WorkGraphText.Ink : WorkGraphText.Muted, frame.Width);
            names[key] = cached = (text, text.BuildGeometry(new Point(0, 0)));
        }
        var origin = new Point(frame.X, frame.Y + (frame.Height - cached.Text.Height) / 2);
        using var move = context.PushTransform(Matrix.CreateTranslation(origin.X, origin.Y));
        if (cached.Halo is { } halo) context.DrawGeometry(null, new Pen(WorkGraphText.Canvas, NameHaloWidth, null, PenLineCap.Flat, PenLineJoin.Round), halo);
        context.DrawText(cached.Text, new Point(0, 0));
    }

    private void DrawChips(DrawingContext context, IEnumerable<WorkGraphModel.PlacedChip> chips)
    {
        foreach (var chip in chips)
        {
            if (chip.Opacity <= 0) continue;
            var from = Model.Lines.TryGetValue(chip.Id, out var line) ? line.Edge.From : "";
            using var opacity = context.PushOpacity(chip.Opacity);
            DrawTag(context, chip, WorkGraphColors.Wire(Tone(from)));
        }
    }

    /// <summary>A request's chip: white with the requester's colour as border and left bar, an envelope, and a tail towards the line. The shadow is one offset copy, not blurred.</summary>
    private static void DrawTag(DrawingContext context, WorkGraphModel.PlacedChip chip, Color wire)
    {
        GraphRect tag = chip.Tag; var point = chip.Anchor;
        var rect = R(tag);
        // Only a chip floating above the line (centered) has a tail; one with an edge on the point touches it.
        // A chip slid into D slides its tail base along its edge and still points at the line.
        if (point.Y > tag.MaxY)
        {
            var baseX = TailBase(point, tag);
            var tail = new StreamGeometry();
            using (var tailContext = tail.Open())
            {
                tailContext.BeginFigure(new Point(baseX - 5, tag.MaxY - 0.5), true);
                tailContext.LineTo(new Point(point.X, point.Y - 1));
                tailContext.LineTo(new Point(baseX + 5, tag.MaxY - 0.5));
                tailContext.EndFigure(true);
            }
            context.DrawGeometry(Solid(wire), null, tail);
        }
        context.DrawRectangle(Solid(Color.FromRgb(0x21, 0x29, 0x3D), 0.08), null, new Rect(rect.X, rect.Y + 1.5, rect.Width, rect.Height), 9, 9);
        context.DrawRectangle(Brushes.White, new Pen(Solid(wire, 0.55), 1), rect, 9, 9);
        using (context.PushClip(new RoundedRect(rect, 9)))
            context.DrawRectangle(Solid(wire), null, new Rect(rect.X, rect.Y, 4, rect.Height));
        // An Oversize chip (taller than D) shows its text scrolled up inside the box, cut 3 pt from its edge.
        using IDisposable? clip = chip.Content > 0 ? context.PushClip(new Rect(rect.X, rect.Y + 3, rect.Width, Math.Max(0, rect.Height - 6))) : null;
        var top = rect.Y + 5 - chip.Scroll;
        // The envelope sits at the first line's height, not the middle of a tall chip.
        // Mac envelope.fill: a filled body with the flap as a white V.
        var envelope = new Rect(rect.X + 9, top + (ChipLineHeight - 10) / 2, WorkGraphText.DetailSize, 10);
        context.DrawRectangle(Solid(wire), null, envelope, 1.5, 1.5);
        var flap = new StreamGeometry();
        using (var flapContext = flap.Open()) { flapContext.BeginFigure(new Point(envelope.X + 1.3, envelope.Y + 2.2), false); flapContext.LineTo(new Point(envelope.X + 7, envelope.Y + 6.2)); flapContext.LineTo(new Point(envelope.X + 12.7, envelope.Y + 2.2)); flapContext.EndFigure(false); }
        context.DrawGeometry(null, new Pen(Brushes.White, 1.1, null, PenLineCap.Round, PenLineJoin.Round), flap);
        context.DrawText(WorkGraphText.Label(chip.Text, WorkGraphText.TextColumn(tag.Width)), new Point(rect.X + 13 + WorkGraphText.DetailSize, top));
    }

    private void DrawEmpty(DrawingContext context)
    {
        var center = new Point(Model.Area.MidX, Model.Area.MidY);
        using var opacity = context.PushOpacity(emptyAlpha);
        // A soft violet circle (220 pt, 8 %) stands in for the Mac's blurred one.
        var glow = new RadialGradientBrush { GradientStops = [new GradientStop(Color.FromArgb(20, 0x61, 0x47, 0xD4), .55), new GradientStop(Color.FromArgb(0, 0x61, 0x47, 0xD4), 1)] };
        context.DrawEllipse(glow, null, center, 160, 160);
        var text = WorkGraphText.Caption(LinuxStrings.WorkGraphView_DrawEmpty_1, NameFontSize, WorkGraphText.Muted);
        context.DrawText(text, new Point(center.X - text.Width / 2, center.Y - text.Height / 2));
    }

    // MARK: Input

    private GraphPoint At(PointerEventArgs e) { var p = e.GetPosition(this); return new(p.X, p.Y); }

    protected override void OnPointerMoved(PointerEventArgs e) { base.OnPointerMoved(e); MoveTo(At(e)); }
    protected override void OnPointerExited(PointerEventArgs e) { base.OnPointerExited(e); hover = null; Wake(); }
    protected override void OnPointerPressed(PointerPressedEventArgs e)
    {
        base.OnPointerPressed(e);
        if (!e.GetCurrentPoint(this).Properties.IsLeftButtonPressed) return;
        Focus(); PressAt(At(e)); e.Pointer.Capture(this);
    }

    protected override void OnPointerReleased(PointerReleasedEventArgs e)
    {
        base.OnPointerReleased(e);
        if (e.InitialPressMouseButton != MouseButton.Left) return;
        // Released before the capture is dropped: losing the capture clears the press.
        ReleaseAt(At(e));
        e.Pointer.Capture(null);
    }

    protected override void OnPointerCaptureLost(PointerCaptureLostEventArgs e) { base.OnPointerCaptureLost(e); press = null; }

    internal void MoveTo(GraphPoint point)
    {
        hover = point;
        Wake();
        if (press is { } held) { var current = press; Model.UpdatePress(ref current, held.Start, point, Model.Clock()); press = current; }
    }

    /// <summary>The member is decided at press time (behavior-spec.md "Tap or click on a member").</summary>
    internal void PressAt(GraphPoint start)
    {
        var created = (WorkGraphPress?)null;
        Model.UpdatePress(ref created, start, start, Model.Clock());
        press = created;
    }

    /// <summary>Under 10 pt of movement and 500 ms is a click and opens the member pressed; hover alone never opens anything.</summary>
    internal void ReleaseAt(GraphPoint point)
    {
        if (press is not { } held) return;
        press = null;
        if (held.Release(point, Model.Clock()) is { } id) OpenMember?.Invoke(id);
    }

    /// <summary>The wheel scrolls the text of an Oversize chip while the pointer is on its box.</summary>
    protected override void OnPointerWheelChanged(PointerWheelEventArgs e)
    {
        base.OnPointerWheelChanged(e);
        // One notch moves three 16 pt lines; a wheel up moves the text down.
        if (Model.ScrollPeek(-e.Delta.Y * 3 * ChipLineHeight, At(e))) { e.Handled = true; Wake(); }
    }

    // MARK: Keyboard (behavior-spec.md: activating a member with Enter/Space on Windows does the same as a tap)

    /// <summary>The member that has the keyboard focus; null until the canvas is focused.</summary>
    internal string? FocusedMember { get; private set; }

    protected override void OnGotFocus(FocusChangedEventArgs e)
    {
        base.OnGotFocus(e);
        if (FocusedMember is null || !Members().Contains(FocusedMember)) FocusedMember = Members().FirstOrDefault();
        Wake();
    }

    protected override void OnLostFocus(FocusChangedEventArgs e) { base.OnLostFocus(e); Wake(); }

    protected override void OnKeyDown(KeyEventArgs e)
    {
        base.OnKeyDown(e);
        if (KeyPressed(e.Key, e.KeyModifiers.HasFlag(KeyModifiers.Shift))) e.Handled = true;
    }

    /// <summary>Tab, Shift+Tab and the arrow keys move between members in drawing order (wrapping); Enter and Space open the focused one.</summary>
    internal bool KeyPressed(Key key, bool shift)
    {
        var members = Members();
        if (members.Count == 0) return false;
        Wake();
        var index = FocusedMember is { } current ? members.IndexOf(current) : -1;
        switch (key)
        {
            case Key.Enter or Key.Space when index >= 0: OpenMember?.Invoke(members[index]); return true;
            case Key.Tab: FocusedMember = members[Wrap(index + (shift ? -1 : 1))]; return true;
            case Key.Right or Key.Down: FocusedMember = members[Wrap(index + 1)]; return true;
            case Key.Left or Key.Up: FocusedMember = members[Wrap(index - 1)]; return true;
            default: return false;
        }
        int Wrap(int value) => ((value % members.Count) + members.Count) % members.Count;
    }

    private List<string> Members() => Items().Where(item => item.IsMember).Select(item => item.Id).ToList();

    internal void FocusMember(string id) { FocusedMember = id; Focus(); Wake(); }

    // MARK: Accessibility

    protected override AutomationPeer OnCreateAutomationPeer() => new WorkGraphPeer(this);

    /// <summary>The members, then the open requests ordered by id (behavior-spec.md "Accessibility and motion").</summary>
    internal IReadOnlyList<WorkGraphItem> Items() =>
    [
        .. Model.Order.Where(id => Model.Bodies.TryGetValue(id, out var body) && body.LeavingAt is null).Select(id => new WorkGraphItem(true, id)),
        .. Model.Lines.Values.Where(line => line.EndedAt is null).OrderBy(line => line.Edge.Id, StringComparer.Ordinal).Select(line => new WorkGraphItem(false, line.Edge.Id))
    ];

    internal string? Describe(WorkGraphItem item)
    {
        if (item.IsMember)
        {
            if (!Model.Bodies.TryGetValue(item.Id, out var body)) return null;
            var minutes = Math.Max(0, (int)((Model.Clock() - body.ActiveSince) / 60));
            var said = body.Node.Working ? LinuxStrings.WorkGraphView_Describe_1(body.Node.Name, minutes) : LinuxStrings.WorkGraphView_Describe_2(body.Node.Name);
            return CloneCount.Badge(body.Node.ActiveCloneCount) is { } total ? $"{said}、{total}" : said;
        }
        if (!Model.Lines.TryGetValue(item.Id, out var line)) return null;
        string Name(string id) => Model.Bodies.TryGetValue(id, out var body) ? body.Node.Name : id;
        var sentence = LinuxStrings.WorkGraphView_Describe_3(Name(line.Edge.From), Name(line.Edge.To));
        return line.Edge.ChipText is { } label ? $"{sentence}: {label}" : sentence;
    }

    /// <summary>The item's box in canvas coordinates; null when it is not drawn.</summary>
    internal Rect? ItemBounds(WorkGraphItem item)
    {
        GraphRect? rect = item.IsMember
            ? Model.Bodies.TryGetValue(item.Id, out var body) ? Model.Frames(body, Model.Clock()).Avatar : null
            : Model.Chips.Blocked.Concat(Model.Chips.Unblocked).Concat(Model.Chips.Above).FirstOrDefault(chip => chip.Id == item.Id)?.Tag;
        return rect is { } r ? new Rect(r.MinX, r.MinY, r.Width, r.Height) : null;
    }

    internal void Open(WorkGraphItem item) { if (item.IsMember) OpenMember?.Invoke(item.Id); }
}

/// <summary>The canvas as a group of members and requests, so a screen reader can read the graph and activate a member like a tap.</summary>
internal sealed class WorkGraphPeer(WorkGraphCanvas owner) : ControlAutomationPeer(owner)
{
    protected override AutomationControlType GetAutomationControlTypeCore() => AutomationControlType.Group;
    protected override string GetClassNameCore() => nameof(WorkGraphCanvas);
    protected override string GetNameCore() => LinuxStrings.MainWindow_BuildSidebar_8;
    protected override IReadOnlyList<AutomationPeer> GetChildrenCore() => owner.Items().Select(item => (AutomationPeer)new WorkGraphItemPeer(this, owner, item)).ToList();
}

internal sealed class WorkGraphItemPeer(WorkGraphPeer parent, WorkGraphCanvas owner, WorkGraphItem item) : AutomationPeer, IInvokeProvider
{
    protected override string GetNameCore() => owner.Describe(item) ?? "";
    protected override AutomationControlType GetAutomationControlTypeCore() => item.IsMember ? AutomationControlType.Button : AutomationControlType.Text;
    protected override string GetClassNameCore() => item.IsMember ? "WorkGraphMember" : "WorkGraphRequest";
    protected override string GetAutomationIdCore() => (item.IsMember ? "work-graph-member-" : "work-graph-edge-") + item.Id;
    // Relative to the window, like ControlAutomationPeer's own rectangle.
    protected override Rect GetBoundingRectangleCore() => owner.ItemBounds(item) is { } bounds && TopLevel.GetTopLevel(owner) is { } root && owner.TranslatePoint(bounds.TopLeft, root) is { } at ? new Rect(at, bounds.Size) : default;
    protected override bool IsControlElementCore() => true;
    protected override bool IsContentElementCore() => true;
    protected override bool IsEnabledCore() => true;
    protected override bool IsKeyboardFocusableCore() => item.IsMember;
    protected override bool HasKeyboardFocusCore() => item.IsMember && owner.IsFocused && owner.FocusedMember == item.Id;
    protected override void SetFocusCore() { if (item.IsMember) owner.FocusMember(item.Id); }
    protected override string? GetAcceleratorKeyCore() => null;
    protected override string? GetAccessKeyCore() => null;
    protected override AutomationPeer? GetLabeledByCore() => null;
    protected override IReadOnlyList<AutomationPeer> GetOrCreateChildrenCore() => [];
    protected override AutomationPeer? GetParentCore() => parent;
    protected override bool ShowContextMenuCore() => false;
    protected override void BringIntoViewCore() { }
    protected override bool TrySetParent(AutomationPeer? newParent) => true;
    public void Invoke() => Dispatcher.UIThread.Post(() => owner.Open(item));
}

/// <summary>The sidebar glyph: three members joined by lines (the Mac uses the SF Symbol point.3.connected.trianglepath.dotted).</summary>
public static class GraphIcon
{
    public static Control Draw(double size, IBrush stroke) => new GraphGlyph(size, stroke);
    private sealed class GraphGlyph : Control
    {
        private readonly IBrush stroke;
        public GraphGlyph(double size, IBrush stroke) { this.stroke = stroke; Width = Height = size; IsHitTestVisible = false; VerticalAlignment = Avalonia.Layout.VerticalAlignment.Center; }
        public override void Render(DrawingContext context)
        {
            var size = Math.Min(Bounds.Width, Bounds.Height); var thickness = size / 12;
            Point top = new(size * .5, size * .17), left = new(size * .15, size * .8), right = new(size * .85, size * .8);
            var pen = new Pen(stroke, thickness, new DashStyle([2, 2], 0));
            context.DrawLine(pen, top, left); context.DrawLine(pen, top, right); context.DrawLine(pen, left, right);
            foreach (var node in new[] { top, left, right }) context.DrawEllipse(stroke, null, node, size * .12, size * .12);
        }
    }
}
