using System.Net;
using System.Text;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class RoomSendViewTests
{
    private const string Rows = """
    {"items":[
      {"id":"two","at":"2026-11-16T00:00:00Z","message":"二人に送ります。","direction":"outgoing","kind":"message","delivery":"delivered","deliveries":[{"name":"ベル","delivery":"delivered"},{"name":"ミナト","delivery":"delivered"}]},
      {"id":"five","at":"2026-11-16T00:01:00Z","message":"五人に送ります。","direction":"outgoing","kind":"message","delivery":"failed","deliveries":[{"name":"ベル","delivery":"delivered"},{"name":"ミナト","delivery":"failed","to_seat":{"kind":"clone","clone_id":"0123456789ab","number":2}},{"name":"ラピ","delivery":"unknown"},{"name":"アニス","delivery":"failed","deliveryTracking":{"schema":"bellteam.delivery-tracking.v1","admission":"accepted","completion":"unknown"}},{"name":"シエロ","delivery":"stopped"}]},
      {"id":"re","at":"2026-11-16T00:02:00Z","message":"今の件の続きです。","direction":"outgoing","kind":"message","delivery":"delivered","reply_to":{"id":"two","available":true,"sender":{"id":"user","name":"ユーザー"},"at":"2026-11-16T00:00:00Z","text":"二人に送ります。"}}
    ],"has_more":false}
    """;

    private sealed class Server : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.RequestUri!.PathAndQuery switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit&profile=omit" => """{"bots":[{"id":"b1","name":"ベル","displayName":"ベル","online":true}]}""",
                "/api/rooms?avatar=omit" => """{"rooms":[{"id":"r1","name":"チーム","memberIds":["b1"]}]}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => """{"owner":{"name":"利用者"}}""",
                var p when p.StartsWith("/api/rooms/r1/messages") => Rows,
                _ => null
            };
            return Task.FromResult(body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    [Fact]
    public Task ARoomSendIsOneBubbleNamingRecipientsAndWhoWasNotReached() => Ui.Run(async () =>
    {
        var model = new LinuxWorkspace(origin => new BellApi(origin, new Server()));
        var window = new MainWindow(model, persistPlacement: false) { AutoRetry = false, AccountCheck = () => false }; window.Show();
        await model.ConnectAsync("http://localhost:1/", listen: false);
        await model.SelectAsync(model.Entries.Single(entry => entry.Target.IsRoom));
        for (var round = 0; round < 10 && model.Opening; round++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(20); }
        using (model)
        {
            var cards = window.GetVisualDescendants().OfType<MessageCard>().ToDictionary(card => card.MessageId!);
            string[] Texts(string id) => cards[id].GetVisualDescendants().OfType<TextBlock>().Where(text => text.IsEffectivelyVisible).Select(text => text.Text ?? "").ToArray();
            foreach (var id in new[] { "two", "five" })
            {
                var send = Timeline.RoomSend(model.Messages.Single(item => item.Message.Id == id).Message)!;
                Assert.Contains(send.Recipients, Texts(id));
                foreach (var line in send.Lines) Assert.Contains(line.Text, Texts(id));
            }
            Assert.Equal(4, Timeline.RoomSend(model.Messages.Single(item => item.Message.Id == "five").Message)!.Lines.Count);
            Assert.DoesNotContain(Texts("five"), text => text.Contains(Timeline.StatusText("failed")) && text.Contains(':'));
            Assert.Contains("二人に送ります。", Texts("re"));
        }
        window.Close();
    });
}
