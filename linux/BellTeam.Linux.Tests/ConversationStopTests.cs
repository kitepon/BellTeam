using System.Net;
using System.Text;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class ConversationStopTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task SelectedConversationShowsTheStopReceiptAndKeepsTheOrdinarySend(bool confirmed)
    {
        using var server = new StopServer(confirmed);
        using var model = new LinuxWorkspace(origin => new BellApi(origin, server));
        await model.ConnectAsync("http://localhost", listen: false);
        var conversation = model.Entries.Single(entry => entry.Target.Id == "b1");
        await model.SelectAsync(conversation);

        Assert.True(model.CurrentBotCanStop);
        await model.StopCurrentAsync();
        Assert.Equal(confirmed ? StopNotice.Confirmed(conversation.Name) : StopNotice.Sent, model.StopResult);

        model.DraftText = "Continue";
        await model.SendAsync();
        Assert.Equal(conversation.Target, model.Selected!.Target);
        Assert.Equal(new[] { "/api/bots/b1/stop", "/api/bots/b1/messages" }, server.Posts);
        Assert.Null(model.SendError);
    }

    private sealed class StopServer(bool confirmed) : HttpMessageHandler
    {
        private readonly HttpMessageInvoker reads = new(new FakeServer());
        public List<string> Posts { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (request.Method == HttpMethod.Post)
            {
                Posts.Add(path);
                return path == "/api/bots/b1/stop"
                    ? confirmed
                        ? Json(HttpStatusCode.OK, """{"botId":"b1","status":"interrupted","sessionPreserved":true}""")
                        : Json(HttpStatusCode.Accepted, """{"botId":"b1","status":"stop_sent"}""")
                    : Json(HttpStatusCode.OK, """{"delivery_id":"resume"}""");
            }
            return path == "/api/queue"
                ? Json(HttpStatusCode.OK, """{"items":[{"id":"q1","botId":"b1","status":"running"}]}""")
                : reads.SendAsync(request, token);
        }

        private static Task<HttpResponseMessage> Json(HttpStatusCode status, string body) =>
            Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") });

        protected override void Dispose(bool disposing)
        {
            if (disposing) reads.Dispose();
            base.Dispose(disposing);
        }
    }
}
