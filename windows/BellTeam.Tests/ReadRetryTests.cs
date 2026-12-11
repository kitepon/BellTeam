using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using BellTeam.Core;

namespace BellTeam.Tests;

// BugHub 52b5ec54 (Apple #4057): a real local TCP server whose reused keep-alive connection goes silent, as when the network leg is cut.
public sealed class ReadRetryTests
{
    private const string Body = """{"items":[],"has_more":false}""";

    [Fact]
    public async Task TimedOutGetOnReusedConnectionIsSentOnceMoreOnANewConnection()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0); listener.Start();
        var connections = 0; var requestsOnFirst = 0; var held = new System.Collections.Concurrent.ConcurrentBag<TcpClient>(); // the silent connection must stay referenced, or a GC finalizes its socket and resets it
        _ = Task.Run(async () =>
        {
            while (true)
            {
                var client = await listener.AcceptTcpClientAsync(); var index = Interlocked.Increment(ref connections); held.Add(client);
                _ = Task.Run(async () =>
                {
                    using var _ = client; var stream = client.GetStream(); var buffer = new byte[4096];
                    try
                    {
                        while (true)
                        {
                            var text = new StringBuilder();
                            while (!text.ToString().Contains("\r\n\r\n")) { var n = await stream.ReadAsync(buffer); if (n == 0) return; text.Append(Encoding.ASCII.GetString(buffer, 0, n)); }
                            if (index == 1 && Interlocked.Increment(ref requestsOnFirst) > 1) { await Task.Delay(Timeout.Infinite); return; }
                            await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {Body.Length}\r\n\r\n{Body}"));
                        }
                    }
                    catch (Exception) { }
                });
            }
        });
        using var api = new BellApi(new($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/"));
        await api.GetAsync<MessagePage>("/api/bots/a/messages");
        var watch = System.Diagnostics.Stopwatch.StartNew();
        var page = await api.GetAsync<MessagePage>("/api/bots/a/messages", limit: TimeSpan.FromMilliseconds(500));
        Assert.False(page.HasMore);
        Assert.Equal(2, connections);
        Assert.InRange(watch.Elapsed.TotalSeconds, 0.4, 5);
        GC.KeepAlive(held);
    }

    [Fact]
    public async Task TimeoutEndedByANonCancellationExceptionIsRetriedToo()
    {
        var sent = 0;
        using var api = new BellApi(new("http://localhost/"), new StubHandler(async (_, token) =>
        {
            if (Interlocked.Increment(ref sent) == 1) { try { await Task.Delay(Timeout.Infinite, token); } catch (OperationCanceledException) { throw new IOException("Canceled"); } }
            return StubHandler.Json(Body);
        }));
        Assert.False((await api.GetAsync<MessagePage>("/api/x", limit: TimeSpan.FromMilliseconds(200))).HasMore);
        Assert.Equal(2, sent);
    }

    [Fact]
    public async Task CancelledTokenIsNotRetried()
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0); listener.Start();
        using var api = new BellApi(new($"http://127.0.0.1:{((IPEndPoint)listener.LocalEndpoint).Port}/"));
        using var cts = new CancellationTokenSource(300);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => api.GetAsync<MessagePage>("/api/x", cts.Token));
    }
}
