using System.Net;
using System.Text;
using BellTeam.Core;

namespace BellTeam.Linux;

// Owner 2026-12-04: a room row's subtitle is the room's newest member work summary (N102 room.summary); without one it is today's fallback.
public sealed class RoomSummaryTests
{
    private sealed class Server : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.RequestUri!.PathAndQuery switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit&profile=omit" => """{"bots":[]}""",
                "/api/rooms?avatar=omit" => """{"rooms":[{"id":"r1","name":"A","purpose":"P1","memberIds":[],"summary":{"text":"working on the PR","botId":"b1","at":"2026-12-04T09:00:00Z"},"recent":{"id":"1","at":"2026-12-04T08:00:00Z","message":"hello","direction":"incoming"}},{"id":"r2","name":"B","purpose":"P2","memberIds":[],"summary":null,"recent":{"id":"2","at":"2026-12-04T08:00:00Z","message":"newest log","direction":"incoming"}},{"id":"r3","name":"C","purpose":"P3","memberIds":[]}]}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => """{"owner":{"name":"me"}}""",
                _ => null
            };
            return Task.FromResult(body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    [Fact]
    public Task TheSubtitleIsTheRoomSummaryWhenThereIsOneElseTheFallback() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server()));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        string Sub(string id) => workspace.Entries.Single(entry => entry.Target.Id == id).PreviewText;
        Assert.Equal("working on the PR", Sub("r1")); Assert.Equal("newest log", Sub("r2")); Assert.Equal("P3", Sub("r3"));
    });
}
