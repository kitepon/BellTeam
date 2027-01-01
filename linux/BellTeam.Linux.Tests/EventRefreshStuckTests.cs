using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using BellTeam.Core;

namespace BellTeam.Linux.Tests;

public class EventRefreshStuckTests
{
    private static HttpResponseMessage Json(string json, HttpStatusCode status = HttpStatusCode.OK) => new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };
    private sealed class Server : HttpMessageHandler
    {
        public bool NextStreamFirst;
        public int Reads, Streams;
        public readonly TaskCompletionSource StreamTwo = new(TaskCreationOptions.RunContinuationsAsynchronously), Failed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/api/events")
            {
                var n = Interlocked.Increment(ref Streams);
                if (n == 2) { StreamTwo.TrySetResult(); if (!NextStreamFirst) await Failed.Task; }
                if (n > 2) await Task.Delay(Timeout.Infinite, token);
                var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new StreamContent(new MemoryStream(Encoding.UTF8.GetBytes("data: {\"at\":\"2026-10-13T00:00:00Z\"}\n\n"))) };
                response.Content.Headers.ContentType = new MediaTypeHeaderValue("text/event-stream");
                return response;
            }
            // Read 1 is the connection's own. Read 2 fails only after the stream that asked for it has ended.
            if (path == "/api/bots" && Interlocked.Increment(ref Reads) == 2) { await StreamTwo.Task; _ = Task.Delay(300).ContinueWith(_ => Failed.TrySetResult()); throw new HttpRequestException("connection lost"); }
            return Json(path switch { "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => """{"bots":[]}""", "/api/rooms" => """{"rooms":[]}""", "/api/queue" => """{"items":[]}""", "/api/owner" => """{"owner":{"name":"u"}}""", _ => """{"items":[],"has_more":false}""" });
        }
    }

    // NextStreamFirst: the next stream's event is in before the old read fails, and nothing else follows it.
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task AReadThatFailsAfterItsStreamEndedDoesNotStopLaterReads(bool nextStreamFirst)
    {
        var server = new Server { NextStreamFirst = nextStreamFirst };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost");
        for (var i = 0; i < 500 && Volatile.Read(ref server.Reads) < 3; i++) await Task.Delay(20);
        Assert.True(server.Reads >= 3, $"reads={server.Reads} streams={server.Streams}");
    }
}
