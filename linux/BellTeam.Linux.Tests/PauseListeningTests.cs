using System.Net;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class PauseListeningTests
{
    // Answers the reads from FakeServer; the event stream request is counted and stays open until cancelled.
    private sealed class Counting : HttpMessageHandler
    {
        public int Streams;
        private readonly HttpMessageInvoker inner = new(new FakeServer());
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            if (request.RequestUri!.AbsolutePath != "/api/events") return await inner.SendAsync(request, token);
            Interlocked.Increment(ref Streams);
            await Task.Delay(Timeout.Infinite, token);
            return new HttpResponseMessage(HttpStatusCode.OK);
        }
    }

    [Fact]
    public async Task PauseClosesTheStreamAndResumeOpensOneAgain()
    {
        var server = new Counting();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost");
        await Until(() => server.Streams == 1);
        await workspace.ResumeListeningAsync(); await Task.Delay(100);
        Assert.Equal(1, server.Streams);   // still listening: resume is a no-op
        workspace.PauseListening(); await Task.Delay(100);
        Assert.Equal(1, server.Streams);   // paused: no reconnect on the backoff
        await workspace.ResumeListeningAsync();
        await Until(() => server.Streams == 2);
    }

    private static async Task Until(Func<bool> done) { for (var turn = 0; turn < 200 && !done(); turn++) await Task.Delay(20); Assert.True(done()); }
}
