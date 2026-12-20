using System.Net;
using System.Text;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Linux;

// auth-unification-live-pty: the live-terminal form of harness-auth / setup input, and the snapshot fields the clients read.
public sealed class LiveTerminalTests
{
    private sealed class Handler(string body) : HttpMessageHandler
    {
        public readonly List<string> Calls = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Calls.Add(request.Method + " " + request.RequestUri!.PathAndQuery + " " + (request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken)));
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }
    }
    private const string Snapshot = """{"harness":"codex","removable":true,"startWarning":null,"auth":{"status":"waiting","session_id":"s1","input_required":false,"terminal":{"screen":"Sign in\n> 1","cols":120,"rows":40,"seq":3,"alive":true,"redacted":true}}}""";

    [Fact]
    public async Task TheLiveInputCarriesTheSessionIdAndSubmitOrAKeyOnBothRoutes()
    {
        var handler = new Handler(Snapshot); var api = new BellApi(new("http://localhost/"), handler);
        var auth = new HarnessAuthenticationApi(api); var setup = new SetupApi(api);
        await auth.InputAsync("codex", "abc", null, sessionId: "s1", submit: true); await auth.InputAsync("codex", null, "Ctrl+C", sessionId: "s1");
        await auth.InputAsync("codex", "x", null, sessionId: "s1", terminalId: "mac");
        try { await setup.InputAsync("1", null, sessionId: "s1", submit: true); } catch (BellApiException) { }
        Assert.Equal(string.Join("\n", ["POST /api/harness-auth/codex/input {\"session_id\":\"s1\",\"text\":\"abc\",\"submit\":true}", "POST /api/harness-auth/codex/input {\"session_id\":\"s1\",\"key\":\"Ctrl\\u002BC\"}", "POST /api/harness-auth/codex/input?terminalId=mac {\"session_id\":\"s1\",\"text\":\"x\"}", "POST /api/setup/auth/input {\"session_id\":\"s1\",\"text\":\"1\",\"submit\":true}"]), string.Join("\n", handler.Calls));
    }

    [Fact]
    public async Task TheSnapshotCarriesTheTerminalTheSessionAndTheUniformFields()
    {
        var answer = await new HarnessAuthenticationApi(new BellApi(new("http://localhost/"), new Handler(Snapshot))).StatusAsync("codex");
        Assert.True(answer.Removable); Assert.Null(answer.StartWarning); Assert.Equal("s1", answer.Auth!.SessionId);
        Assert.Equal(new AuthenticationTerminal("Sign in\n> 1", 120, 40, 3, true, true), answer.Auth.Terminal);
        var row = JsonSerializer.Deserialize<HarnessAuthenticationsResponse>("""{"harnesses":[{"id":"claude","name":"Claude Code","members":1,"startWarning":null,"removable":false}]}""", BellApi.Json)!.Harnesses[0];
        Assert.False(row.Removable);
    }

    [Fact]
    public void OnlyAChangedScreenRedrawsInPlace()
    {
        var before = new AuthenticationState { Status = "waiting", SessionId = "s1", Terminal = new("a", 120, 40, 1, true, true) };
        Assert.True(LiveTerminalPanel.OnlyScreenChanged(before, before with { Terminal = new("b", 120, 40, 2, true, true) }));
        Assert.False(LiveTerminalPanel.OnlyScreenChanged(before, before with { Status = "authenticated" }));
        Assert.False(LiveTerminalPanel.OnlyScreenChanged(before, before with { Terminal = null }));
    }
}
