using System.Collections.Concurrent;
using System.IO;
using System.IO.Pipelines;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Tests;

// An event names the lists it changed; the refresh reads those and keeps the rest (EventListRule, Workspace.RefreshAsync).
public class EventListsTests
{
    private const EventLists None = EventLists.None, Bots = EventLists.Bots, Rooms = EventLists.Rooms, Queue = EventLists.Queue;

    [Theory]
    [InlineData("""{"at":"2026-10-13T00:00:00Z"}""", EventLists.All)]
    [InlineData("""{"all":true,"topics":["rooms"],"botIds":[],"roomIds":[]}""", EventLists.All)]
    [InlineData("""{"all":false,"topics":[],"botIds":[],"roomIds":[]}""", EventLists.All)]
    [InlineData("""{"all":false,"topics":["rooms","browser"],"botIds":[],"roomIds":[]}""", EventLists.All)]
    [InlineData("""{"all":false,"topics":["timeline"],"botIds":["bot-a"],"roomIds":[]}""", Bots)]
    [InlineData("""{"all":false,"topics":["requests"],"botIds":[],"roomIds":["room-a"]}""", Rooms)]
    [InlineData("""{"all":false,"topics":["questions"],"botIds":["bot-a"],"roomIds":["room-a"]}""", Bots | Rooms)]
    [InlineData("""{"all":false,"topics":["timeline"],"botIds":[],"roomIds":[]}""", None)]
    [InlineData("""{"all":false,"topics":["queue"],"botIds":[],"roomIds":["room-a"]}""", Queue)]
    [InlineData("""{"all":false,"topics":["queue"],"botIds":["bot-a"],"roomIds":[]}""", Queue | Bots)]
    [InlineData("""{"all":false,"topics":["bots"],"botIds":[],"roomIds":[]}""", Bots)]
    [InlineData("""{"all":false,"topics":["job-titles"],"botIds":[],"roomIds":[]}""", Bots)]
    [InlineData("""{"all":false,"topics":["rooms"],"botIds":[],"roomIds":[]}""", Rooms)]
    [InlineData("""{"all":false,"topics":["owner"],"botIds":[],"roomIds":[]}""", EventLists.Owner)]
    [InlineData("""{"all":false,"topics":["settings"],"botIds":[],"roomIds":[]}""", EventLists.Banner)]
    [InlineData("""{"all":false,"topics":["seat_approvals"],"botIds":["bot-a"],"roomIds":[]}""", EventLists.SeatApprovals)]
    [InlineData("""{"all":false,"topics":["owner","settings","rooms"],"botIds":[],"roomIds":[]}""", EventLists.Owner | EventLists.Banner | Rooms)]
    public void AnEventNamesItsLists(string json, EventLists expected)
    {
        using var document = JsonDocument.Parse(json);
        Assert.Equal(expected, EventListRule.For(document.RootElement));
    }

    private static readonly string[] Lists = ["/api/bots", "/api/rooms", "/api/queue", "/api/owner", "/api/accounts", "/api/seat-approvals"];

    private sealed class Codec : IImageCodec<object>
    {
        public Task<object> DecodeAsync(byte[] bytes) => Task.FromResult(new object());
        public Task<(ImageAttachment Data, object? Preview)> ReadAsync(string path) => throw new NotSupportedException();
        public (byte[] Png, object Preview) Pasted(object image) => throw new NotSupportedException();
    }

    private sealed class Server : HttpMessageHandler
    {
        private readonly ConcurrentDictionary<string, int> reads = new();
        private readonly List<Pipe> streams = [];
        public Func<string, int, Task>? Hold;
        public int Streams { get { lock (streams) return streams.Count; } }
        public int[] Reads => Lists.Select(path => reads.GetValueOrDefault(path)).ToArray();
        public int Messages => reads.GetValueOrDefault("/api/bots/bot-a/messages");
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/api/events")
            {
                var pipe = new Pipe();
                lock (streams) streams.Add(pipe);
                var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(pipe.Reader.AsStream()) };
                response.Content.Headers.ContentType = new MediaTypeHeaderValue("text/event-stream");
                return response;
            }
            var read = reads.AddOrUpdate(path, 1, (_, count) => count + 1);
            if (Hold is { } hold) await hold(path, read);
            return new(HttpStatusCode.OK) { Content = new StringContent(path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/bots" => """{"bots":[{"id":"bot-a","name":"A","displayName":"A","harness":"codex","profileText":"","online":true,"recent":null}]}""",
                "/api/rooms" => """{"rooms":[{"id":"room-a","name":"R","purpose":"","memberIds":["bot-a"],"recent":null}]}""",
                "/api/queue" => """{"items":[]}""", "/api/owner" => """{"owner":{"name":"u"}}""",
                "/api/accounts" => """{"accounts":[]}""", "/api/seat-approvals" => """{"approvals":[]}""",
                _ => """{"items":[],"has_more":false}""",
            }, Encoding.UTF8, "application/json") };
        }
        public async Task EventAsync(string json)
        {
            Pipe pipe; lock (streams) pipe = streams[^1];
            await pipe.Writer.WriteAsync(Encoding.UTF8.GetBytes($"data: {json}\n\n"));
        }
        public void EndStream() { lock (streams) streams[^1].Writer.Complete(); }
    }

    private static async Task<(Workspace<object> Workspace, Server Server, Func<int> Changes)> ConnectAsync(Func<int, CancellationToken, Task>? retryDelay = null)
    {
        var server = new Server(); var changes = 0;
        var workspace = new Workspace<object>(new Codec(), action => action(), origin => new BellApi(origin, server), retryDelay: retryDelay ?? ((_, token) => Task.Delay(Timeout.Infinite, token)));
        workspace.ServerChanged += () => Interlocked.Increment(ref changes);
        await workspace.ConnectAsync("http://localhost");
        await Until(() => server.Streams == 1);
        Assert.Equal([1, 1, 1, 1, 1, 1], server.Reads);
        return (workspace, server, () => Volatile.Read(ref changes));
    }

    [Fact]
    public async Task ATargetedEventReadsOnlyItsListsAndTheRowsKeepTheRest()
    {
        var (workspace, server, changes) = await ConnectAsync();
        using var _ = workspace;
        await server.EventAsync("""{"all":false,"topics":["rooms"],"botIds":[],"roomIds":[]}""");
        await Until(() => changes() == 1);
        Assert.Equal([1, 2, 1, 1, 1, 1], server.Reads);
        // The rows are rebuilt from the Bot list read before.
        Assert.Equal(2, workspace.Entries.Count);
        // No list named: nothing is read, and the schedule editors still hear the event.
        await server.EventAsync("""{"all":false,"topics":["timeline"],"botIds":[],"roomIds":[]}""");
        await Until(() => changes() == 2);
        Assert.Equal([1, 2, 1, 1, 1, 1], server.Reads);
        Assert.Equal(2, workspace.Entries.Count);
        // all:true, a missing topic list and an unknown topic read everything, as before.
        await server.EventAsync("""{"all":true,"topics":["settings"],"botIds":[],"roomIds":[]}""");
        await Until(() => changes() == 3);
        await server.EventAsync("""{"at":"2026-10-13T00:00:00Z"}""");
        await Until(() => changes() == 4);
        await server.EventAsync("""{"all":false,"topics":["browser"],"botIds":[],"roomIds":[]}""");
        await Until(() => changes() == 5);
        Assert.Equal([4, 5, 4, 4, 4, 4], server.Reads);
    }

    [Fact]
    public async Task EventsDuringAReadAddTheirListsToTheNextRead()
    {
        var (workspace, server, changes) = await ConnectAsync();
        using var _ = workspace;
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        server.Hold = (path, read) => path == "/api/bots" && read == 2 ? gate.Task : Task.CompletedTask;
        await server.EventAsync("""{"all":false,"topics":["bots"],"botIds":[],"roomIds":[]}""");
        await Until(() => server.Reads[0] == 2);
        await server.EventAsync("""{"all":false,"topics":["rooms"],"botIds":[],"roomIds":[]}""");
        await server.EventAsync("""{"all":false,"topics":["owner"],"botIds":[],"roomIds":[]}""");
        await Task.Delay(200);
        Assert.Equal([2, 1, 1, 1, 1, 1], server.Reads);
        gate.SetResult();
        // One more read, 1 s after the first: the two lists the later events named, and no other.
        await Until(() => changes() == 2);
        Assert.Equal([2, 2, 1, 2, 1, 1], server.Reads);
    }

    // The open conversation is read only for an event that names it (AppStore.applyTargetedEvent), and that need waits for the next read like the lists do.
    [Fact]
    public async Task TheOpenConversationIsReadOnlyForItsOwnEvents()
    {
        var (workspace, server, changes) = await ConnectAsync();
        using var _ = workspace;
        await workspace.SelectAsync(workspace.Entries.Single(entry => !entry.Target.IsRoom));
        Assert.Equal(1, server.Messages);
        await server.EventAsync("""{"all":false,"topics":["timeline"],"botIds":["bot-b"],"roomIds":["room-a"]}""");
        await Until(() => changes() == 1);
        Assert.Equal(1, server.Messages);
        await server.EventAsync("""{"all":false,"topics":["timeline"],"botIds":["bot-a"],"roomIds":[]}""");
        await Until(() => changes() == 2);
        Assert.Equal(2, server.Messages);
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        server.Hold = (path, read) => path == "/api/bots" && read == 4 ? gate.Task : Task.CompletedTask;
        await server.EventAsync("""{"all":false,"topics":["bots"],"botIds":[],"roomIds":[]}""");
        await Until(() => server.Reads[0] == 4);
        await server.EventAsync("""{"all":false,"topics":["queue"],"botIds":["bot-a"],"roomIds":[]}""");
        await server.EventAsync("""{"all":false,"topics":["rooms"],"botIds":[],"roomIds":[]}""");
        await Task.Delay(200);
        gate.SetResult();
        await Until(() => changes() == 4);
        Assert.Equal(3, server.Messages);
    }

    [Fact]
    public async Task TheFirstEventAfterAReconnectReadsEverything()
    {
        var (workspace, server, changes) = await ConnectAsync((_, _) => Task.CompletedTask);
        using var _ = workspace;
        server.EndStream();
        await Until(() => server.Streams == 2);
        await server.EventAsync("""{"all":false,"topics":["rooms"],"botIds":[],"roomIds":[]}""");
        await Until(() => changes() == 1);
        Assert.Equal([2, 2, 2, 2, 2, 2], server.Reads);
        // The stream is up again: the next event is limited to its lists.
        await server.EventAsync("""{"all":false,"topics":["rooms"],"botIds":[],"roomIds":[]}""");
        await Until(() => changes() == 2);
        Assert.Equal([2, 3, 2, 2, 2, 2], server.Reads);
    }

    [Fact]
    public async Task AReadThatFailedIsHealedByTheNextEvent()
    {
        var (workspace, server, changes) = await ConnectAsync();
        using var _ = workspace;
        // Android: the app comes back to the foreground and its one read of everything fails; the failure is not shown and the stream is not the reconnect path.
        workspace.PauseListening();
        var failing = true;
        server.Hold = (path, _) => path == "/api/rooms" && Volatile.Read(ref failing) ? Task.FromException(new HttpRequestException("connection lost")) : Task.CompletedTask;
        await workspace.ResumeListeningAsync();
        await Until(() => server.Streams == 2);
        Assert.Equal(0, changes());
        Volatile.Write(ref failing, false);
        var before = server.Reads;
        await server.EventAsync("""{"all":false,"topics":["bots"],"botIds":[],"roomIds":[]}""");
        await Until(() => changes() == 1);
        Assert.Equal(before.Select(count => count + 1), server.Reads);
        // Healed: the next event is limited to its lists again.
        await server.EventAsync("""{"all":false,"topics":["owner"],"botIds":[],"roomIds":[]}""");
        await Until(() => changes() == 2);
        Assert.Equal(before.Select((count, list) => count + (list == 3 ? 2 : 1)), server.Reads);
    }

    private static async Task Until(Func<bool> done)
    {
        for (var turn = 0; turn < 250 && !done(); turn++) await Task.Delay(20);
        Assert.True(done());
    }
}
