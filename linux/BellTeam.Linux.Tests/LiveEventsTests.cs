using System.Net;
using System.Text;
using BellTeam.Linux;
using BellTeam.Core;

namespace BellTeam.Linux.Tests;

// The stream is wrapped the way Android's handler wraps it: a server event must arrive although nothing follows it.
public sealed class LiveEventsTests
{
    [Fact]
    public async Task AnEventArrivesBeforeTheNextBytes()
    {
        using var net = new Net("data: " + new string('x', 47000) + "\n\n");
        using var api = new BellApi(new Uri("http://localhost"), new LiveEvents(new Server(net)));
        await using var events = api.EventStreamAsync("/api/events", () => { }).GetAsyncEnumerator();
        try
        {
            Assert.True(await events.MoveNextAsync().AsTask().WaitAsync(TimeSpan.FromSeconds(5)));
            Assert.Equal(47000, events.Current.Data.Length);
        }
        finally { net.More.Set(); }
    }

    private sealed class Server(Stream net) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var content = new StreamContent(new BufferedStream(net));
            content.Headers.ContentType = new("text/event-stream");
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = content });
        }
    }

    // Gives the text, then keeps the reader waiting, like a quiet event stream.
    private sealed class Net(string text) : MemoryStream(Encoding.UTF8.GetBytes(text))
    {
        public readonly ManualResetEventSlim More = new();
        public override int Read(byte[] buffer, int offset, int count)
        {
            if (Position == Length) More.Wait();
            return base.Read(buffer, offset, count);
        }
        public override int Read(Span<byte> buffer)
        {
            if (Position == Length) More.Wait();
            return base.Read(buffer);
        }
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default) => new(Task.Run(() => Read(buffer.Span), token));
        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken token) => ReadAsync(buffer.AsMemory(offset, count), token).AsTask();
    }
}
