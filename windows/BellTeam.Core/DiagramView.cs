using System.Net;
using System.Runtime.CompilerServices;
using System.Text.Json;

namespace BellTeam.Core;

// The 図面 tab's data (docs/architecture/modules/diagram-view/app-contract.md). Ids are opaque; the server does the layout and the marks.
public sealed record DiagramSnapshot
{
    public string? Epoch { get; init; }
    public long Version { get; init; }
    public DateTimeOffset? At { get; init; }
    /// <summary>ready | building | empty | failed; Diagram is null unless ready.</summary>
    public string Status { get; init; } = "ready";
    public string[] Degraded { get; init; } = [];
    public Diagram? Diagram { get; init; }
    /// <summary>The diagrams above this one, top first (the way up); null when the server did not send it.</summary>
    public DiagramRef[]? Path { get; init; }
}
public sealed record DiagramRef(string Id, string? Title);
public sealed record Diagram
{
    public required string Id { get; init; }
    public string Kind { get; init; } = "";
    public string Title { get; init; } = "";
    public double Width { get; init; }
    public double Height { get; init; }
    public DiagramNode[] Nodes { get; init; } = [];
    public DiagramEdge[] Edges { get; init; } = [];
    public DiagramRelated[] Related { get; init; } = [];
    public DiagramTask[] Tasks { get; init; } = [];
}
public sealed record DiagramNode
{
    public required string Id { get; init; }
    public string Kind { get; init; } = "";
    public string Title { get; init; } = "";
    public string? Note { get; init; }
    public double X { get; init; }
    public double Y { get; init; }
    public double W { get; init; }
    public double H { get; init; }
    public string? Parent { get; init; }
    public string? Opens { get; init; }
    public bool Initial { get; init; }
    public bool Working { get; init; }
    public bool Focus { get; init; }
    public string[] Marks { get; init; } = [];
    public DiagramRelated[] Related { get; init; } = [];
    public DiagramTask[] Tasks { get; init; } = [];
}
public sealed record DiagramEdge
{
    public required string Id { get; init; }
    public string From { get; init; } = "";
    public string To { get; init; } = "";
    public string? Label { get; init; }
    /// <summary>[x, y] from From to To; the arrowhead is at the end.</summary>
    public double[][] Points { get; init; } = [];
    /// <summary>null | answer (dashed arrow) | lifeline (thin dashed, no arrowhead).</summary>
    public string? Style { get; init; }
    public bool Working { get; init; }
    public string[] Marks { get; init; } = [];
}
public sealed record DiagramRelated
{
    public required string Id { get; init; }
    public string Title { get; init; } = "";
    public string Kind { get; init; } = "";
    public bool Working { get; init; }
    public bool Focus { get; init; }
    public string[] Marks { get; init; } = [];
}
/// <summary>Id is the chart card's id; State pending | in-progress | done.</summary>
public sealed record DiagramTask(string Id, string? Title, string? Producer, string? Lane, string State = "pending");
public sealed record DiagramChange
{
    public string? Epoch { get; init; }
    public long Version { get; init; }
    public DateTimeOffset? At { get; init; }
    public string[] Degraded { get; init; } = [];
    public DiagramNode[] Nodes { get; init; } = [];
    public DiagramEdge[] Edges { get; init; } = [];
    public string[] RemovedNodes { get; init; } = [];
    public string[] RemovedEdges { get; init; } = [];
    public double? Width { get; init; }
    public double? Height { get; init; }
    /// <summary>The whole new list, null when unchanged (also Tasks).</summary>
    public DiagramRelated[]? Related { get; init; }
    public DiagramTask[]? Tasks { get; init; }
}
/// <summary>One stream event; neither set = gone (the open diagram no longer exists).</summary>
public sealed record DiagramEvent(DiagramSnapshot? Snapshot = null, DiagramChange? Change = null);

public static class DiagramView
{
    /// <summary>The diagram after one change, or null when it does not follow (other epoch, a skipped version, no diagram): reconnect.</summary>
    public static DiagramSnapshot? Apply(DiagramSnapshot? snapshot, DiagramChange change)
    {
        if (snapshot is null || change.Epoch != snapshot.Epoch || change.Version != snapshot.Version + 1) return null;
        // While there is no diagram the server still tells a change of `degraded`.
        if (snapshot.Diagram is not { } diagram)
            return change.Nodes.Length == 0 && change.Edges.Length == 0 ? snapshot with { Version = change.Version, At = change.At, Degraded = change.Degraded } : null;
        return snapshot with
        {
            Version = change.Version, At = change.At, Degraded = change.Degraded,
            Diagram = diagram with
            {
                Nodes = Merge(diagram.Nodes, change.Nodes, change.RemovedNodes, node => node.Id),
                Edges = Merge(diagram.Edges, change.Edges, change.RemovedEdges, edge => edge.Id),
                Width = change.Width ?? diagram.Width, Height = change.Height ?? diagram.Height,
                Related = change.Related ?? diagram.Related, Tasks = change.Tasks ?? diagram.Tasks,
            },
        };
    }

    private static T[] Merge<T>(T[] old, T[] set, string[] removed, Func<T, string> id)
    {
        var merged = old.ToList();
        var at = new Dictionary<string, int>();
        for (var index = 0; index < merged.Count; index++) at[id(merged[index])] = index;
        foreach (var item in set)
            if (at.TryGetValue(id(item), out var index)) merged[index] = item;
            else { at[id(item)] = merged.Count; merged.Add(item); }
        var gone = removed.ToHashSet();
        return merged.Where(item => !gone.Contains(id(item))).ToArray();
    }

    /// <summary>The mark that fills a box: the first of removed, changed, planned; unknown marks are ignored.</summary>
    public static string? Fill(IReadOnlyList<string> marks)
        => marks.Contains("removed") ? "removed" : marks.Contains("changed") ? "changed" : marks.Contains("planned") ? "planned" : null;

    public static string EventsPath(string projectId, string? diagram, string? task)
    {
        var query = string.Join('&', new[] { diagram is null ? null : "diagram=" + Uri.EscapeDataString(diagram), task is null ? null : "task=" + Uri.EscapeDataString(task) }.OfType<string>());
        return $"/api/lattice/charts/{Uri.EscapeDataString(projectId)}/diagram/events" + (query.Length > 0 ? "?" + query : "");
    }

    /// <summary>One SSE event; null for a name this app does not know.</summary>
    public static DiagramEvent? Parse(string? name, string data)
    {
        try
        {
            return name switch
            {
                "snapshot" => JsonSerializer.Deserialize<DiagramSnapshot>(data, BellApi.Json) is { } snapshot ? new(snapshot) : null,
                "change" => JsonSerializer.Deserialize<DiagramChange>(data, BellApi.Json) is { } change ? new(Change: change) : null,
                "gone" => new(),
                _ => null,
            };
        }
        catch (JsonException error) { throw new BellApiException(CoreStrings.LatticeChart_LatticeEventsAsync_1(error.Message)); }
    }

    public static async IAsyncEnumerable<DiagramEvent> DiagramEventsAsync(this BellApi api, string projectId, string? diagram, string? task, Action onActivity, [EnumeratorCancellation] CancellationToken token = default)
    {
        await foreach (var (name, data) in api.EventStreamAsync(EventsPath(projectId, diagram, task), onActivity, token))
            if (Parse(name, data) is { } item) yield return item;
    }
}

public enum DiagramConnection { Connecting, Live, Reconnecting, Unavailable, Gone, NotFound, Login }

/// <summary>
/// One open diagram (one feed per diagram opened): the last snapshot with the changes applied, and the connection. A drop, 35 s of silence or a change that does not follow keeps
/// the drawing and reconnects with the chart stream's waits; gone, a missing chart and a lost sign-in end it.
/// </summary>
public sealed class DiagramViewFeed
{
    public delegate IAsyncEnumerable<DiagramEvent> Opener(Action onActivity, CancellationToken token);
    public DiagramSnapshot? Snapshot { get; private set; }
    // diagram-view-connection.machine.json: an event is the name of the state asked for.
    private readonly StateMachineRunner link = new(StateMachines.Load("diagram-view-connection"));
    public DiagramConnection Connection => Enum.Parse<DiagramConnection>(link.Value.GetValue<string>(), ignoreCase: true);
    public event Action? Changed;
    private readonly Func<TimeSpan, CancellationToken, Task> delay;
    private readonly TimeSpan silence;
    public DiagramViewFeed(Func<TimeSpan, CancellationToken, Task>? delay = null, TimeSpan? silence = null) { this.delay = delay ?? Task.Delay; this.silence = silence ?? TimeSpan.FromSeconds(35); }

    public async Task RunAsync(Opener open, CancellationToken token)
    {
        var attempt = 0;
        while (!token.IsCancellationRequested)
        {
            using var quiet = CancellationTokenSource.CreateLinkedTokenSource(token);
            try
            {
                quiet.CancelAfter(silence);
                var read = false;   // a change only follows a snapshot of the same stream
                await foreach (var item in open(() => quiet.CancelAfter(silence), quiet.Token).WithCancellation(quiet.Token))
                {
                    if (item.Snapshot is { } whole)
                    {
                        // Only the first snapshot carries the path up; the same diagram keeps it.
                        Snapshot = whole.Path is null && whole.Diagram?.Id == Snapshot?.Diagram?.Id ? whole with { Path = Snapshot?.Path } : whole;
                        read = true;
                    }
                    else if (item.Change is { } change)
                    {
                        if (!read || DiagramView.Apply(Snapshot, change) is not { } next) break;
                        Snapshot = next;
                    }
                    else { Set(DiagramConnection.Gone); return; }
                    attempt = 0;
                    Set(DiagramConnection.Live, force: true);
                }
                Set(DiagramConnection.Reconnecting);
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (BellApiException error) when (error.RequiresLogin) { Set(DiagramConnection.Login); return; }
            catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound && error.Code == "LATTICE_CHART_NOT_FOUND") { Set(DiagramConnection.NotFound); return; }
            catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound && error.Code == "DIAGRAM_NOT_FOUND") { Set(DiagramConnection.Gone); return; }
            catch (BellApiException error) when (error.Code == "DIAGRAM_VIEW_UNAVAILABLE") { Set(DiagramConnection.Unavailable); }
            catch (Exception) { Set(DiagramConnection.Reconnecting); }
            try { await delay(TimeSpan.FromMilliseconds(LatticeChart.BackoffMs(attempt++)), token); } catch (OperationCanceledException) { return; }
        }
    }
    private void Set(DiagramConnection next, bool force = false) { if (!force && next == Connection) return; link.Send(next.ToString().ToLowerInvariant()); Changed?.Invoke(); }
}

/// <summary>One level the user is on; the app keeps its zoom and position here (Scale 0 = as first opened). Diagram null = the server picks (the top, or the task's).</summary>
public sealed class DiagramLevel(string? diagram)
{
    public string? Diagram { get; } = diagram;
    public string? Title { get; set; }
    public double Scale { get; set; }
    public double X { get; set; }
    public double Y { get; set; }
}

/// <summary>The way the user took (app-contract "Way back"). Task = the card id of a visit from 「図面で見る」, sent with every diagram of the visit.</summary>
public sealed class DiagramTrail(string? task = null)
{
    private readonly List<DiagramLevel> levels = [new(null)];
    public string? Task { get; } = task;
    public DiagramLevel Current => levels[^1];
    /// <summary>null on the first level: back leaves the tab (to the task's 詳細 when Task is set).</summary>
    public DiagramLevel? Previous => levels.Count > 1 ? levels[^2] : null;
    public void Open(string diagram) => levels.Add(new(diagram));
    public bool Back()
    {
        if (levels.Count < 2) return false;
        levels.RemoveAt(levels.Count - 1);
        return true;
    }
}
