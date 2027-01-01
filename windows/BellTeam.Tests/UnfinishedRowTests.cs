using System.Net.Http;
using System.Text.Json;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// machine-stream.md "Held unfinished rows are re-read": delivery changes in place, so an unfinished row older than the newest 10 is read again.
public sealed class UnfinishedRowTests
{
    private sealed record Row(string Id, int Second, string? Delivery = null, bool Tool = false, string Text = "");
    private sealed class Server
    {
        public List<Row> History { get; } = [];
        public List<string> Before { get; } = [];
        public bool FailBefore;
        public bool ReadsById; // read-light.md D7b: false is a server from before the ids read
        public List<string[]> ById { get; } = [];
        public HttpResponseMessage Answer(HttpRequestMessage request)
        {
            var path = request.RequestUri!.AbsolutePath; var query = request.RequestUri.Query;
            if (path.EndsWith("/messages"))
            {
                string Value(string name) => query.TrimStart('?').Split('&').Select(part => part.Split('=')).Where(part => part[0] == name).Select(part => Uri.UnescapeDataString(part[1])).FirstOrDefault() ?? "";
                var rows = History.OrderBy(row => row.Second).ToList();
                var asked = query.TrimStart('?').Split('&').Where(part => part.StartsWith("ids=")).Select(part => Uri.UnescapeDataString(part[4..])).ToArray();
                if (asked.Length != 0) ById.Add(asked);
                if (asked.Length != 0 && ReadsById) rows = rows.Where(row => asked.Contains(row.Id)).ToList();
                else if (Value("after") is { Length: > 0 } after) rows = rows.Skip(rows.FindIndex(row => row.Id == after) + 1).ToList();
                else
                {
                    if (Value("before") is { Length: > 0 } before) { Before.Add(before); if (FailBefore) return new(System.Net.HttpStatusCode.InternalServerError); rows = rows.Take(rows.FindIndex(row => row.Id == before)).ToList(); }
                    rows = rows.TakeLast(int.Parse(Value("limit") is { Length: > 0 } limit ? limit : "10")).ToList(); // an older server answers ids with its newest page
                }
                return StubHandler.Json(JsonSerializer.Serialize(new { items = rows.Select(row => new { id = row.Id, kind = row.Tool ? "machine_event" : "message", direction = "outgoing", at = DateTimeOffset.UnixEpoch.AddSeconds(row.Second), message = row.Id, delivery = row.Delivery,
                    delivery_tracking = new { state = row.Delivery ?? "none" }, image_urls = new[] { "/i/" + row.Id },
                    machine_event = row.Tool ? new { view = "tool_use", display = "fold", fold_group = "tool", text = row.Text } : null }), has_more = false, by_ids = asked.Length != 0 && ReadsById }));
            }
            return StubHandler.Json(path switch { "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => ApiTests.Bots, "/api/owner" => ApiTests.Owner, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, "/api/settings" => """{"settings":[{"id":"routing","status":"enabled"}]}""", _ => "{}" });
        }
    }

    private static IEnumerable<Row> Rows(string prefix, int from, int count) => Enumerable.Range(from, count).Select(second => new Row(prefix + second, second));
    private static async Task<Workspace> OpenAsync(Server server)
    {
        var workspace = new Workspace(origin => new BellApi(origin, new StubHandler((request, _) => Task.FromResult(server.Answer(request)))));
        await workspace.ConnectAsync("http://localhost", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(entry => !entry.Target.IsRoom));
        return workspace;
    }
    private static string? Delivery(Workspace workspace, string id) => workspace.Messages.Single(item => item.Message.Id == id).Message.Delivery;
    private static void Finish(Server server) => server.History[server.History.FindIndex(row => row.Id == "u")] = new Row("u", 100, "delivered");

    [Theory]
    [InlineData(9, 0)]
    [InlineData(10, 1)]
    [InlineData(12, 1)]
    [InlineData(25, 1)]
    public async Task AnUnfinishedRowIsReadAgainWhereverItIs(int following, int pages)
    {
        var server = new Server(); server.History.Add(new("u", 100, "running")); server.History.AddRange(Rows("r", 101, following));
        using var workspace = await OpenAsync(server);
        Finish(server); await workspace.RefreshAsync();
        Assert.Equal("delivered", Delivery(workspace, "u")); Assert.Equal(pages, server.Before.Count);
        await workspace.RefreshAsync();
        Assert.Equal(pages, server.Before.Count); // finished: no further reads
        Assert.Equal(following + 1, workspace.Messages.Count);
    }

    [Fact]
    public async Task TheLastHeldRowIsFoundWhen25RowsArriveInOneRefresh()
    {
        var server = new Server(); server.History.Add(new("u", 100, "queued"));
        using var workspace = await OpenAsync(server);
        Finish(server); server.History.AddRange(Rows("r", 101, 25)); await workspace.RefreshAsync();
        Assert.Equal("delivered", Delivery(workspace, "u")); Assert.Equal(["r101"], server.Before);
    }

    [Fact]
    public async Task APageWithoutTheRowIsFollowedByAnotherAndItsNewRowsGoInPlace()
    {
        var server = new Server(); server.History.Add(new("u", 100, "unknown")); server.History.AddRange(Rows("r", 200, 12));
        using var workspace = await OpenAsync(server);
        Finish(server); server.History.AddRange(Rows("gap", 101, 10)); await workspace.RefreshAsync();
        Assert.Equal("delivered", Delivery(workspace, "u")); Assert.Equal(["r200", "gap101"], server.Before);
        Assert.Equal(server.History.OrderBy(row => row.Second).Select(row => row.Id), workspace.Messages.Select(item => item.Message.Id));
    }

    [Fact]
    public async Task OneReadByIdReturnsEveryUnfinishedRow()
    {
        var server = new Server { ReadsById = true };
        server.History.AddRange(Enumerable.Range(1, 60).Select(second => new Row("u" + second, second, "running")));
        server.History.AddRange(Rows("r", 100, 12));
        using var workspace = await OpenAsync(server);
        var held = workspace.Messages.Where(item => item.Message.Delivery == "running").Select(item => item.Message.Id).ToArray();
        server.History[server.History.FindIndex(row => row.Id == held[0])] = new(held[0], int.Parse(held[0][1..]), "delivered");
        await workspace.RefreshAsync();
        Assert.Equal(held.Reverse().Chunk(50), server.ById); // newest first, at most 50 a request
        Assert.Equal(2, server.ById.Count);
        Assert.Empty(server.Before);
        Assert.Equal("delivered", Delivery(workspace, held[0]));
    }

    [Fact]
    public async Task AServerWithoutTheReadByIdIsAskedOnce()
    {
        var server = new Server(); server.History.Add(new("u", 100, "running")); server.History.AddRange(Rows("r", 101, 12));
        using var workspace = await OpenAsync(server);
        await workspace.RefreshAsync();
        await workspace.RefreshAsync();
        Assert.Single(server.ById);
        Assert.Equal(["r101", "r101"], server.Before);
    }

    // A refresh that brings nothing new announces no row and writes the list once, also with a folded line, arrays, JSON values and a held unfinished row.
    [Fact]
    public async Task AnUnchangedRefreshDrawsNothingAgain()
    {
        var server = new Server(); server.History.Add(new("u", 100, "running")); server.History.AddRange(Rows("old", 101, 15));
        server.History.AddRange([new("t1", 200, Tool: true), new("t2", 201, Tool: true), new("last", 202)]);
        using var workspace = await OpenAsync(server);
        var announced = new List<string>();
        foreach (var item in workspace.Messages) item.PropertyChanged += (_, _) => announced.Add(item.Message.Id);
        var writes = workspace.ListWrites;
        await workspace.RefreshAsync();
        Assert.Equal((0, 1), (announced.Count, workspace.ListWrites - writes));
        server.History[server.History.FindIndex(row => row.Id == "t2")] = new("t2", 201, Tool: true, Text: "changed");
        await workspace.RefreshAsync();
        Assert.Equal(["t1"], announced); // the folded line, by its head row
    }

    [Fact]
    public async Task AFailedExtraPageKeepsTheNewRowsAndShowsNoError()
    {
        var server = new Server(); server.History.Add(new("u", 100, "running")); server.History.AddRange(Rows("r", 101, 12));
        using var workspace = await OpenAsync(server);
        Finish(server); server.History.Add(new("new", 300)); server.FailBefore = true; await workspace.RefreshAsync();
        Assert.Equal("running", Delivery(workspace, "u")); Assert.Equal("new", workspace.Messages[^1].Message.Id); Assert.Equal("", workspace.ConnectionError ?? "");
    }
}
