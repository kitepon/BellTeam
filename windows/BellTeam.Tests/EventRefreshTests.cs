using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// refresh.machine.json through the Workspace: events that arrive during a read share one more read, 1 s later.
public class EventRefreshTests
{
    [Fact]
    public async Task EventsDuringAReadShareOneSpacedRead()
    {
        var reads = 0;
        var gate = new TaskCompletionSource();
        using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler(async (request, token) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/api/events")
            {
                var events = string.Concat(Enumerable.Repeat("data: {\"at\":\"2026-10-13T00:00:00Z\"}\n\n", 3));
                var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(new MemoryStream(Encoding.UTF8.GetBytes(events))) };
                response.Content.Headers.ContentType = new MediaTypeHeaderValue("text/event-stream");
                return response;
            }
            // The first read is the connection's own; the second is the one the first event starts.
            if (path == "/api/bots" && Interlocked.Increment(ref reads) == 2) await gate.Task;
            return StubHandler.Json(path switch { "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => ApiTests.Bots, "/api/rooms" => ApiTests.Rooms, "/api/queue" => ApiTests.EmptyQueue, "/api/owner" => ApiTests.Owner, _ => ApiTests.Page });
        })), retryDelay: (_, token) => Task.Delay(Timeout.Infinite, token));

        await workspace.ConnectAsync("http://localhost");
        await Until(() => Volatile.Read(ref reads) == 2);
        await Task.Delay(200);
        Assert.Equal(2, Volatile.Read(ref reads));
        var released = System.Diagnostics.Stopwatch.GetTimestamp();
        gate.SetResult();
        await Until(() => Volatile.Read(ref reads) == 3);
        Assert.True(System.Diagnostics.Stopwatch.GetElapsedTime(released) >= TimeSpan.FromMilliseconds(900));
        await Task.Delay(1300);
        Assert.Equal(3, Volatile.Read(ref reads));
    }

    private static async Task Until(Func<bool> done)
    {
        for (var turn = 0; turn < 250 && !done(); turn++) await Task.Delay(20);
        Assert.True(done());
    }
}
