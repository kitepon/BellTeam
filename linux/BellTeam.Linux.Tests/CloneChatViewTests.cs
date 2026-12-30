using System.Net;
using System.Text;
using Avalonia.Controls;
using Avalonia.LogicalTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// conversation/clone-chat.md "Apps": the tab bar, the send-target line and the room-style speaker header of the 1-on-1 chat.
public sealed class CloneChatViewTests
{
    private const string Clone = "0123456789ab";

    [Fact]
    public Task TabsFilterTheLogAndEveryBotRowNamesItsSpeaker() => Ui.Run(async () =>
    {
        using var server = new CloneServer();
        using var model = new LinuxWorkspace(origin => new BellApi(origin, server));
        var bar = new SeatTabBar(model); var line = new SeatTargetLine(model);
        await model.ConnectAsync("http://localhost", listen: false);
        await model.SelectAsync(model.Entries.Single(entry => entry.Target.Id == "b1"));
        bar.Update();

        var tabs = ((StackPanel)bar.Content!).Children.Cast<Button>().ToArray();
        Assert.True(bar.IsVisible); Assert.Equal(3, tabs.Length);
        Assert.True(line.IsVisible); Assert.Equal(model.SendTargetLabel, line.Text);
        Assert.True(Names(model, "m-main").Contains("ベル") && Names(model, "m-clone").Contains("ベル（分身1）"), string.Join("|", Names(model, "m-main")) + " // " + string.Join("|", Names(model, "m-clone")) + " // " + model.ShowSpeakers);
        Assert.Contains("ベル（分身1）", Names(model, "m-clone"));
        Assert.Single(Cards(model, "m-main").OfType<Button>(), button => button.Content is AvatarTile);

        await model.SelectSeatAsync(Clone);
        Assert.Contains(server.Reads, read => read.StartsWith("/api/bots/b1/messages?") && read.EndsWith("&seat=" + Clone));
        bar.Update();
        Assert.Equal(model.SendTargetLabel, line.Text);
    });

    // clone-chat.md "Speaker name": the server's name is Japanese, so every place builds it from the member's name.
    [Fact]
    public Task QuoteForwardAndPeerRowsNameTheCloneFromTheList() => Ui.Run(async () =>
    {
        using var server = new CloneServer();
        using var model = new LinuxWorkspace(origin => new BellApi(origin, server));
        await model.ConnectAsync("http://localhost", listen: false);
        await model.SelectAsync(model.Entries.Single(entry => entry.Target.Id == "b1"));
        var number = CloneChat.Name("ベル", 1);
        var quoting = Names(model, "m-quote");
        Assert.Contains(number, quoting);
        Assert.Contains(quoting, text => text?.Contains(number) == true && text != number);
        Assert.DoesNotContain(quoting, text => text?.Contains("server name") == true);
        Assert.Contains(Names(model, "m-peer"), text => text?.Contains(number) == true);
    });

    private static IEnumerable<ILogical> Cards(LinuxWorkspace model, string id) => new MessageCard(model.Messages.Single(item => item.Message.Id == id), model).GetLogicalDescendants();
    private static IEnumerable<string?> Names(LinuxWorkspace model, string id) => Cards(model, id).OfType<TextBlock>().Select(text => text.Text);

    private sealed class CloneServer : HttpMessageHandler
    {
        private readonly HttpMessageInvoker reads = new(new FakeServer());
        public List<string> Reads { get; } = [];

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.PathAndQuery;
            Reads.Add(path);
            if (path.StartsWith("/api/bots?")) return Json("""{"bots":[{"id":"b1","name":"ベル","displayName":"ベル","online":true,"clones":[{"cloneId":"0123456789ab","number":1}]}]}""");
            if (path.StartsWith("/api/bots/b1/messages?")) return Json("""{"items":[{"id":"m-main","at":"2026-11-12T00:00:00Z","message":"hi","direction":"incoming"},{"id":"m-clone","at":"2026-11-12T00:00:01Z","message":"yo","direction":"incoming","sender":{"id":"b1","name":"ベル（分身1）"},"from_seat":{"kind":"clone","clone_id":"0123456789ab","number":1}},{"id":"m-quote","at":"2026-11-12T00:00:02Z","message":"re","direction":"incoming","reply_to":{"id":"m-clone","available":true,"text":"yo","sender":{"id":"b1","name":"server name","clone":{"number":1}}},"origin":{"kind":"forward","content_start":0,"from":{"id":"b1","name":"server name","clone":{"number":1}}}},{"id":"m-peer","at":"2026-11-12T00:00:03Z","kind":"peer","direction":"received","message":"p","peer":"b1","peer_name":"server name","from_seat":{"kind":"clone","clone_id":"0123456789ab","number":1}}],"has_more":false}""");
            return reads.SendAsync(request, token);
        }

        private static Task<HttpResponseMessage> Json(string body) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });

        protected override void Dispose(bool disposing)
        {
            if (disposing) reads.Dispose();
            base.Dispose(disposing);
        }
    }
}
