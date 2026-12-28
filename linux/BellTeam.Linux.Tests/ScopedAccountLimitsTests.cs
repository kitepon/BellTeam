using System.Net;
using System.Text;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Media;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class ScopedAccountLimitsTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public Task ShowsEveryScopeAndOnlyHighlightsTheFirstUsableFallback(bool compact) => Ui.Run(async () =>
    {
        using var server = new Server();
        using var workspace = new LinuxWorkspace(uri => new BellApi(uri, server));
        await workspace.ConnectAsync("http://localhost:8788", listen: false);
        var window = new SettingsWindow(workspace, compactHidden: compact ? [] : null);
        window.Show();
        try
        {
            await window.InitializeAsync(SettingsPage.Ai);
            if (compact) await window.SelectAsync(SettingsPage.Ai);
            Layout();
            var limits = window.GetVisualDescendants().OfType<TextBlock>()
                .Where(line => AutomationProperties.GetAutomationId(line)?.StartsWith("account-limit-", StringComparison.Ordinal) == true)
                .ToDictionary(line => AutomationProperties.GetAutomationId(line)!, line => line.Text);
            var expected = new Dictionary<string, (string Scope, string? ResetAt)>
            {
                ["claude-1st-sonnet"] = ("sonnet", Server.Recovery),
                ["claude-1st-opus"] = ("opus", null),
                ["claude-2nd-all"] = ("all", null),
                ["antigravity-1st-third_party"] = ("third_party", Server.Recovery),
                ["codex-1st-gpt-5"] = ("gpt-5", null),
                ["grok-1st-grok-heavy"] = ("grok-heavy", null),
                ["cursor-1st-all"] = ("all", null),
                ["gemini-web-1st-model:carbon"] = ("model:carbon", Server.Recovery)
            };
            Assert.Equal(expected.Count, limits.Count);
            foreach (var (key, limit) in expected)
                Assert.Equal(AccountText.ScopedLimitText(new(limit.Scope, null, limit.ResetAt, null)), limits["account-limit-" + key]);
            var resets = window.GetVisualDescendants().OfType<Button>()
                .Select(AutomationProperties.GetAutomationId).Where(id => id?.StartsWith("account-limit-reset-", StringComparison.Ordinal) == true);
            Assert.Equal(new[] { "antigravity-1st", "claude-1st", "claude-2nd", "codex-1st", "cursor-1st", "gemini-web-1st", "grok-1st" }
                .Select(id => "account-limit-reset-" + id), resets.Order());

            await window.SelectAsync(SettingsPage.Fallback);
            Layout();
            var actives = window.GetVisualDescendants().OfType<TextBlock>()
                .Where(row => AutomationProperties.GetAutomationId(row)?.StartsWith("fallback-active-step-", StringComparison.Ordinal) == true)
                .ToDictionary(row => AutomationProperties.GetAutomationId(row)!);
            // A limited Gemini Web home step (model "3-carbon" matches scope model:carbon) moves the highlight to the next step.
            Assert.Equal(new[] { "fallback-active-step-0-3", "fallback-active-step-3-1" }, actives.Keys.Order());
            var active = actives["fallback-active-step-0-3"];
            var highlight = Assert.IsType<Border>(active.GetVisualParent());
            Assert.NotNull(highlight.Background);
            Assert.NotNull(highlight.BorderBrush);
            Assert.True(highlight.BorderThickness.Left > 0);
            Assert.Equal(FontWeight.SemiBold, active.FontWeight);
            Assert.Contains("grok-free", active.Text);
            Assert.True(server.ExactReads >= 2);
        }
        finally { window.Close(); }

        void Layout() { Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); }
    });

    private sealed class Server : HttpMessageHandler
    {
        public const string Recovery = "2026-12-09T16:45:00Z";
        public int ExactReads { get; private set; }
        private readonly HttpMessageInvoker fallback = new(new FakeServer());

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var uri = request.RequestUri!;
            if (uri.PathAndQuery == "/api/accounts?limitScopes=exact") ExactReads++;
            var body = uri.PathAndQuery switch
            {
                "/api/accounts?limitScopes=exact" => $$"""
                    {"harnesses":[
                      {"harness":"claude","knownLimited":[{"scope":"sonnet","resetAt":"{{Recovery}}"}],"slots":[{"slot":"1st","loggedIn":true,"limits":[{"scope":"sonnet","resetAt":"{{Recovery}}","limitId":"sonnet-1"},{"scope":"opus","limitId":"opus-1"}]},{"slot":"2nd","loggedIn":true,"limits":[{"scope":"all","limitId":"claude-2"}]}]},
                      {"harness":"antigravity","slots":[{"slot":"1st","limits":[{"scope":"third_party","resetAt":"{{Recovery}}","limitId":"antigravity-1"}]}]},
                      {"harness":"codex","slots":[{"slot":"1st","limits":[{"scope":"gpt-5","limitId":"codex-1"}]}]},
                      {"harness":"grok","slots":[{"slot":"1st","limits":[{"scope":"grok-heavy","limitId":"grok-1"}]}]},
                      {"harness":"cursor","slots":[{"slot":"1st","limits":[{"scope":"all","limitId":"cursor-1"}]}]},
                      {"harness":"gemini-web","slots":[{"slot":"1st","loggedIn":true,"limits":[{"scope":"model:carbon","resetAt":"{{Recovery}}","limitId":"gemini-web-1"}]}]}
                    ]}
                    """,
                "/api/harness-auth" => """
                    {"harnesses":[{"id":"claude","name":"Claude"},{"id":"codex","name":"Codex"},{"id":"grok","name":"Grok"},{"id":"cursor","name":"Cursor"},{"id":"gemini-web","name":"Gemini Web"}]}
                    """,
                "/api/settings/rateLimitFallback" => """
                    {"rateLimitFallback":{"revision":"test","patterns":[
                      {"steps":[{"harness":"claude","model":"sonnet"},{"harness":"antigravity","model":"claude-opus"},{"harness":"codex","model":"gpt-5"},{"harness":"grok","model":"grok-free"}]},
                      {"steps":[{"harness":"cursor","model":"auto"},{"harness":"codex","model":"gpt-5"}]},
                      {"steps":[{"harness":"antigravity","model":"gemini-pro"},{"harness":"grok","model":"grok-free"}]},
                      {"steps":[{"harness":"gemini-web","model":"3-carbon"},{"harness":"grok","model":"grok-free"}]}
                    ]}}
                    """,
                "/api/models" => """{"models":{}}""",
                _ => null
            };
            return body is null ? fallback.SendAsync(request, token) : Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) fallback.Dispose();
            base.Dispose(disposing);
        }
    }
}
