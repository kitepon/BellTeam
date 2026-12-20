using System.Net;
using System.Net.Http.Json;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class RulesPageTests
{
    private const string Rules = "SECTION guards\n  RULE guards.one\n    DO: keep it; NEVER: drop it\n    EXCEPT: on outage\n";

    [Fact]
    public Task EverySectionRuleAndClauseShowsWithItsBadge() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Backend()));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var window = new SettingsWindow(workspace, compactHidden: []) { Width = 900, Height = 900 };
        window.Show();
        try
        {
            await window.SelectAsync(SettingsPage.Rules);
            for (var i = 0; i < 200 && !Has("RULE guards.one"); i++) await Task.Delay(20);
            Assert.True(Has("SECTION guards"));
            Assert.True(Has("RULE guards.one"));
            Assert.True(Has("keep it") && Has("drop it") && Has("on outage"));
            foreach (var keyword in new[] { "DO", "NEVER", "EXCEPT" }) Assert.True(Has(new UserRulesDocument.Clause(keyword, "").Label), keyword);
        }
        finally { window.Close(); }

        bool Has(string label) { Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); return window.GetVisualDescendants().OfType<TextBlock>().Any(text => text.Text == label || text.Text?.Contains(label, StringComparison.Ordinal) == true); }
    });

    private sealed class Backend : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token) => request.RequestUri!.AbsolutePath switch
        {
            "/api/user-rules" => Reply(new { text = Rules }),
            "/api/session" => Reply(new { authenticated = true, authMode = "local" }),
            "/api/setup" => Reply(new { phase = "ready", harnesses = Array.Empty<string>(), complete = true }),
            "/api/bots" => Reply(new { bots = Array.Empty<string>() }),
            "/api/rooms" => Reply(new { rooms = Array.Empty<string>() }),
            "/api/queue" => Reply(new { items = Array.Empty<string>() }),
            _ => Reply(new { }, HttpStatusCode.NotFound)
        };
        private static Task<HttpResponseMessage> Reply(object body, HttpStatusCode status = HttpStatusCode.OK) => Task.FromResult(new HttpResponseMessage(status) { Content = JsonContent.Create(body) });
    }
}
