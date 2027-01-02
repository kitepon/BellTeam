using System.Net;
using System.Runtime.CompilerServices;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class DiagramViewTests
{
    private const string Whole = """
        {"schema":"bellteam.diagram-view.v1","epoch":"e","version":12,"status":"ready","degraded":[],"path":[{"id":"top","title":"全体"}],
         "diagram":{"id":"m","kind":"module","title":"M","width":10,"height":20,
           "nodes":[{"id":"a","kind":"part","title":"A","note":null,"x":1,"y":2,"w":3,"h":4,"parent":null,"opens":null,"working":true,"marks":["changed","planned"],
                     "tasks":[{"id":"p/t","title":"T","producer":null,"lane":"bot-1","state":"in-progress"}]},
                    {"id":"b","kind":"part","title":"B"}],
           "edges":[{"id":"ab","from":"a","to":"b","label":null,"points":[[1,2],[3,4]],"style":"answer"}]}}
        """;

    private static DiagramSnapshot Snapshot() => DiagramView.Parse("snapshot", Whole)!.Snapshot!;
    private static DiagramChange Change(long version, string epoch = "e") => DiagramView.Parse("change", $$"""
        {"epoch":"{{epoch}}","version":{{version}},"degraded":["source"],"nodes":[{"id":"a","title":"A2"},{"id":"c","title":"C"}],"edges":[],
         "removedEdges":["ab"],"removedNodes":["b"],"width":30,"tasks":[{"id":"p/u","state":"done"}]}
        """)!.Change!;

    [Fact]
    public void ALargeDiagramOpensReadableAndFitShowsAllOfIt()
    {
        Assert.Equal(.6, BellTeam.App.LatticeDiagramView.FitScale(1000, 600, 832, 2184, opening: true));
        Assert.Equal(600d / 2184, BellTeam.App.LatticeDiagramView.FitScale(1000, 600, 832, 2184, opening: false), 9);
        Assert.Equal(1, BellTeam.App.LatticeDiagramView.FitScale(1000, 600, 400, 300, opening: true));
    }

    [Fact]
    public void A_snapshot_is_read_and_a_change_is_applied_in_place()
    {
        var before = Snapshot();
        Assert.Equal(("bot-1", "in-progress"), (before.Diagram!.Nodes[0].Tasks[0].Lane, before.Diagram.Nodes[0].Tasks[0].State));
        Assert.Equal(3, before.Diagram.Edges[0].Points[1][0]);
        Assert.Equal("changed", DiagramView.Fill(before.Diagram.Nodes[0].Marks));
        Assert.Null(DiagramView.Fill(["new-mark"]));

        var after = DiagramView.Apply(before, Change(13))!;
        Assert.Equal(["A2", "C"], after.Diagram!.Nodes.Select(node => node.Title));
        Assert.Empty(after.Diagram.Edges);
        Assert.Equal((30, 20, 13L), (after.Diagram.Width, after.Diagram.Height, after.Version));
        Assert.Equal(["source"], after.Degraded);
        Assert.Equal("p/u", after.Diagram.Tasks.Single().Id);
        Assert.Same(before.Diagram.Related, after.Diagram.Related);
        Assert.Equal("top", after.Path!.Single().Id);
    }

    [Fact]
    public void A_change_that_does_not_follow_is_not_applied()
    {
        Assert.Null(DiagramView.Apply(Snapshot(), Change(14)));
        Assert.Null(DiagramView.Apply(Snapshot(), Change(13, "other")));
        Assert.Null(DiagramView.Apply(Snapshot() with { Status = "building", Diagram = null }, Change(13)));
        Assert.Null(DiagramView.Apply(null, Change(13)));
        var waiting = Snapshot() with { Status = "building", Diagram = null };
        Assert.Equal(13, DiagramView.Apply(waiting, new() { Epoch = "e", Version = 13, Degraded = ["source"] })!.Version);
    }

    [Fact]
    public void The_route_encodes_opaque_ids()
    {
        Assert.Equal("/api/lattice/charts/p%201/diagram/events", DiagramView.EventsPath("p 1", null, null));
        Assert.Equal("/api/lattice/charts/p/diagram/events?diagram=a%2Fb%23c&task=plan%2Ft1", DiagramView.EventsPath("p", "a/b#c", "plan/t1"));
        Assert.Null(DiagramView.Parse("later", "{}"));
        Assert.Throws<BellApiException>(() => DiagramView.Parse("snapshot", "{"));
    }

    [Fact]
    public async Task The_feed_reconnects_on_a_gap_and_ends_on_gone()
    {
        var feed = new DiagramViewFeed((_, _) => Task.CompletedTask);
        var states = new List<DiagramConnection>(); feed.Changed += () => states.Add(feed.Connection);
        var opens = 0;
        async IAsyncEnumerable<DiagramEvent> Open(Action activity, [EnumeratorCancellation] CancellationToken token)
        {
            await Task.Yield();
            switch (++opens)
            {
                case 1: yield return new(Snapshot()); yield return new(Change: Change(13)); yield return new(Change: Change(15)); break;
                case 2: throw new BellApiException("503", HttpStatusCode.ServiceUnavailable, "DIAGRAM_VIEW_UNAVAILABLE");
                // A new stream starts with its own snapshot; a change before it is a reason to reconnect.
                case 3: yield return new(Change: Change(14)); break;
                default: yield return new(Snapshot() with { Path = null }); yield return new(); break;
            }
        }
        await feed.RunAsync(Open, CancellationToken.None);
        Assert.Equal(4, opens);
        Assert.Equal([DiagramConnection.Live, DiagramConnection.Live, DiagramConnection.Reconnecting, DiagramConnection.Unavailable, DiagramConnection.Reconnecting, DiagramConnection.Live, DiagramConnection.Gone], states);
        Assert.Equal("top", feed.Snapshot!.Path!.Single().Id);
    }

    [Theory]
    [InlineData(HttpStatusCode.NotFound, "DIAGRAM_NOT_FOUND", DiagramConnection.Gone)]
    [InlineData(HttpStatusCode.NotFound, "LATTICE_CHART_NOT_FOUND", DiagramConnection.NotFound)]
    [InlineData(HttpStatusCode.Unauthorized, null, DiagramConnection.Login)]
    public async Task The_feed_stops_for_a_refusal_it_cannot_outwait(HttpStatusCode status, string? code, DiagramConnection expected)
    {
        var feed = new DiagramViewFeed((_, _) => Task.CompletedTask);
        async IAsyncEnumerable<DiagramEvent> Open(Action activity, [EnumeratorCancellation] CancellationToken token)
        {
            await Task.Yield();
            if (status != 0) throw new BellApiException("x", status, code);
            yield break;
        }
        await feed.RunAsync(Open, CancellationToken.None);
        Assert.Equal(expected, feed.Connection);
    }

    [Fact]
    public void The_trail_goes_back_one_level_and_keeps_the_view()
    {
        var trail = new DiagramTrail("plan/t1");
        trail.Current.Scale = 2;
        Assert.False(trail.Back());
        trail.Open("m");
        Assert.Null(trail.Previous!.Diagram);
        Assert.True(trail.Back());
        Assert.Equal((2, "plan/t1"), (trail.Current.Scale, trail.Task));
    }

    [Fact]
    public void The_chart_keys_are_false_on_an_older_server()
    {
        var old = JsonSerializer.Deserialize<LatticeSnapshot>("""{"projectId":"p","cards":[{"id":"a"}]}""", BellApi.Json)!;
        Assert.False(old.Diagrams);
        Assert.False(old.Cards[0].Diagram);
        var now = JsonSerializer.Deserialize<LatticeSnapshot>("""{"projectId":"p","diagrams":true,"cards":[{"id":"a","diagram":true}]}""", BellApi.Json)!;
        Assert.True(now.Diagrams && now.Cards[0].Diagram);
    }
}
