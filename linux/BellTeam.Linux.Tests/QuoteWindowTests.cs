using System.Net;
using System.Text;
using System.Text.Json;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// F96: a jump far back draws only the rows around the quoted one, and the newest rows come back by scrolling down.
public sealed class QuoteWindowTests
{
    private sealed class Server : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.PathAndQuery;
            var items = Enumerable.Range(0, 600).Select(i => new Dictionary<string, object?> {
                ["id"] = "m" + i, ["at"] = DateTimeOffset.Parse("2026-11-12T00:00:00Z").AddMinutes(i), ["direction"] = "incoming", ["message"] = "row " + i,
                ["reply_to"] = i == 599 ? new { id = "m99", sender_name = "x", text = "quoted", available = true } : null });
            var body = path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit&profile=omit" => """{"bots":[{"id":"b1","name":"a","displayName":"a","online":true}]}""",
                "/api/rooms?avatar=omit" => """{"rooms":[]}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => """{"owner":{"name":"u"}}""",
                _ when path.StartsWith("/api/bots/b1/messages") => JsonSerializer.Serialize(new { items, has_more = false }),
                _ => null
            };
            return Task.FromResult(body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    [Fact]
    public Task AFarQuoteJumpDrawsAWindowAndScrollingDownReachesTheNewest() => Ui.Run(async () =>
    {
        using var model = new LinuxWorkspace(origin => new BellApi(origin, new Server()));
        var window = new MainWindow(model, persistPlacement: false) { AutoRetry = false, AccountCheck = () => false, Width = 1100, Height = 800 }; window.Show();
        async Task Settle() { for (var i = 0; i < 30; i++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(5); } }
        await model.ConnectAsync("http://localhost:1/", listen: false);
        await model.SelectAsync(model.Entries.Single()); await Settle();
        await model.JumpToAsync(model.Messages.Last().Message.ReplyTo!); await Settle();
        List<string?> Drawn() => window.GetVisualDescendants().OfType<MessageCard>().Select(card => card.MessageId).ToList();
        Assert.Contains("m99", Drawn()); Assert.DoesNotContain("m599", Drawn()); Assert.InRange(Drawn().Count, 1, 100);
        var scroll = window.GetVisualDescendants().OfType<NewestColumn>().Single().FindAncestorOfType<ScrollViewer>()!;
        for (var i = 0; i < 300 && !Drawn().Contains("m599"); i++) { scroll.Offset = new Avalonia.Vector(0, scroll.Extent.Height); await Settle(); }
        Assert.Contains("m599", Drawn()); Assert.Contains("m99", Drawn());
        window.Close();
    });
}
