using System.Net;
using System.Text;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Linux;

// A remote terminal's own AI login (harness-auth ?terminalId=): the request path, the answer's terminal fields, the refusals as the Owner reads them, and the login notice that opens it.
public sealed class TerminalAuthTests
{
    private sealed class Handler(HttpStatusCode status, string body) : HttpMessageHandler
    {
        public readonly List<string> Calls = [];
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Calls.Add(request.Method + " " + request.RequestUri!.PathAndQuery);
            return Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    [Fact]
    public async Task EveryCallCarriesTheTerminalIdAndNoSlotAndTheAnswerNamesTheTerminal()
    {
        var handler = new Handler(HttpStatusCode.OK, """{"harness":"codex","terminalId":"mac mini","reloginSupported":false,"auth":{"status":"authenticated","input_required":false}}""");
        var auth = new HarnessAuthenticationApi(new BellApi(new("http://localhost/"), handler));
        var answer = await auth.StatusAsync("codex", terminalId: "mac mini");
        await auth.StartAsync("codex", terminalId: "mac mini"); await auth.InputAsync("codex", null, "Enter", terminalId: "mac mini"); await auth.CancelAsync("codex", terminalId: "mac mini");
        Assert.Equal(["GET /api/harness-auth/codex?terminalId=mac%20mini", "POST /api/harness-auth/codex/start?terminalId=mac%20mini", "POST /api/harness-auth/codex/input?terminalId=mac%20mini", "POST /api/harness-auth/codex/cancel?terminalId=mac%20mini"], handler.Calls);
        Assert.Equal("mac mini", answer.TerminalId); Assert.False(answer.ReloginSupported);
    }

    [Fact]
    public async Task ARequestWithoutATerminalIsExactlyAsBefore()
    {
        var handler = new Handler(HttpStatusCode.OK, """{"harness":"claude","slot":"2nd","auth":null}""");
        var auth = new HarnessAuthenticationApi(new BellApi(new("http://localhost/"), handler));
        await auth.StatusAsync("claude", slot: "2nd"); await auth.StatusAsync("codex");
        Assert.Equal(["GET /api/harness-auth/claude?slot=2nd", "GET /api/harness-auth/codex"], handler.Calls);
    }

    [Theory]
    [InlineData(HttpStatusCode.Conflict, "HARNESS_AUTH_REMOTE_TARGET_CHANGED", "端末の接続先が変わりました。")]
    [InlineData(HttpStatusCode.ServiceUnavailable, "HARNESS_AUTH_TERMINAL_UNAVAILABLE", "端末に接続できません。")]
    public async Task ARefusalReachesTheOwnerAsTheServersOwnWords(HttpStatusCode status, string code, string message)
    {
        var auth = new HarnessAuthenticationApi(new BellApi(new("http://localhost/"), new Handler(status, JsonSerializer.Serialize(new { error = new { code, message }, code, message }))));
        var error = await Assert.ThrowsAsync<BellApiException>(() => auth.StartAsync("codex", terminalId: "mac"));
        Assert.Equal(status, error.Status); Assert.Contains(message, error.Message);
    }

    [Theory]
    [InlineData("AGENT_AUTH_REQUIRED", "mac", "codex", true)]
    [InlineData("CLAUDE_AUTH_NOT_AUTHENTICATED", "mac", "claude", true)]
    [InlineData("TERMINAL_UNAVAILABLE", "mac", "codex", false)]
    [InlineData("AGENT_AUTH_REQUIRED", null, "codex", false)]
    public void OnlyALoginNoticeOfATerminalMemberOpensThatTerminalsLogin(string code, string? terminalId, string harness, bool opens)
    {
        var json = "{\"bots\":[{\"id\":\"b\",\"name\":\"n\",\"displayName\":\"n\",\"harness\":\"" + harness + "\",\"seatLaunch\":{\"code\":\"" + code + "\"" + (terminalId is null ? "" : ",\"terminalId\":\"" + terminalId + "\"") + "}}]}";
        var bot = JsonSerializer.Deserialize<BotsResponse>(json, BellApi.Json)!.Bots[0];
        var entry = new ConversationEntry(new ChatTarget("b", false), "n", "", DateTimeOffset.UnixEpoch, bot, null);
        Assert.Equal(opens ? (terminalId!, harness) : null, entry.SeatLaunchLogin);
    }
}
