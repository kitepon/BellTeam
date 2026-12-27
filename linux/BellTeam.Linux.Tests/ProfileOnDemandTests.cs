using System.Net;
using System.Text;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// F71: the list leaves the four profile texts out; the profile shows them once Core has read the open member.
public sealed class ProfileOnDemandTests
{
    private sealed class Server : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var body = request.RequestUri!.PathAndQuery switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit&profile=omit" => """{"bots":[{"id":"b1","name":"a","displayName":"a","online":true}]}""",
                "/api/bots/b1" or "/api/bots/b1?avatar=omit" => """{"bot":{"id":"b1","name":"a","profileText":"read on demand","personality":"p","speechStyle":"s","role":"r","harness":"codex"}}""",
                "/api/rooms?avatar=omit" => """{"rooms":[]}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => """{"owner":{"name":"u"}}""",
                "/api/bots/b1/messages?limit=10" or "/api/bots/b1/messages?limit=1000" => """{"items":[],"has_more":false}""",
                _ => null
            };
            return Task.FromResult(body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    [Fact]
    public Task TheProfileShowsTheTextsReadForTheOpenMember() => Ui.Run(async () =>
    {
        using var model = new LinuxWorkspace(origin => new BellApi(origin, new Server()));
        var window = new MainWindow(model, persistPlacement: false) { AutoRetry = false, AccountCheck = () => false, Width = 1280, Height = 800 }; window.Show();
        await model.ConnectAsync("http://localhost:1/", listen: false);
        await model.SelectAsync(model.Entries.Single());
        bool Shown() => window.GetVisualDescendants().OfType<ProfileView>().SelectMany(view => view.GetVisualDescendants().OfType<TextBox>()).Any(box => box.Text == "read on demand");
        for (var i = 0; i < 100 && !Shown(); i++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(20); }
        Assert.True(Shown());
        window.Close();
    });
}
