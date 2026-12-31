using System.Net;
using System.Text;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class SystemSenderTests
{
    private const string Rows = """
    {"items":[
      {"id":"s1","at":"2026-11-16T00:00:00Z","message":"定期の確認","direction":"incoming","kind":"message","sender":{"id":"scheduler","name":"自動実行"}},
      {"id":"r1","at":"2026-11-16T00:01:00Z","message":"了解","direction":"outgoing","kind":"message","reply_to":{"id":"o1","available":true,"sender":{"id":"user","name":"ユーザー"},"at":"2026-11-16T00:00:00Z","text":"前の発言"}}
    ],"has_more":false}
    """;

    private sealed class Server : HttpMessageHandler
    {
        public string Owner = "before";
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.RequestUri!.PathAndQuery switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit&profile=omit" => """{"bots":[{"id":"b1","name":"ベル","displayName":"ベル","online":true}]}""",
                "/api/rooms?avatar=omit" => """{"rooms":[{"id":"r1","name":"R","memberIds":["b1"]}]}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => "{\"owner\":{\"name\":\"" + Owner + "\"}}",
                var p when p.StartsWith("/api/rooms/r1/messages") => Rows,
                _ => null
            };
            return Task.FromResult(body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    [Fact]
    public Task TheFixedSendersAreNamedByIdAndAnOwnerRenameRedraws() => Ui.Run(async () =>
    {
        var server = new Server();
        var model = new LinuxWorkspace(origin => new BellApi(origin, server));
        var window = new MainWindow(model, persistPlacement: false) { AutoRetry = false, AccountCheck = () => false }; window.Show();
        await model.ConnectAsync("http://localhost:1/", listen: false);
        await model.SelectAsync(model.Entries.Single(entry => entry.Target.IsRoom));
        for (var round = 0; round < 10 && model.Opening; round++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(20); }
        using (model)
        {
            IEnumerable<string> Texts() => window.GetVisualDescendants().OfType<TextBlock>().Where(text => text.IsEffectivelyVisible).Select(text => text.Text ?? "");
            Assert.Contains(model.SystemSender("scheduler"), Texts());            model.StartQuote(model.Messages.Select(item => item.Message).Single(row => row.Id == "r1"));
            Dispatcher.UIThread.RunJobs();
            Assert.Contains("before", Texts());
            Assert.Contains(LinuxStrings.MainWindow_UpdateQuoteBar_2("before"), Texts());
            server.Owner = "after";
            await model.RefreshAsync();
            Dispatcher.UIThread.RunJobs();
            Assert.Contains("after", Texts());
            Assert.DoesNotContain("before", Texts());
            Assert.Contains(LinuxStrings.MainWindow_UpdateQuoteBar_2("after"), Texts());
        }
        window.Close();
    });
}
