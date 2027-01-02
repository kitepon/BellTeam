using System.Text.Json;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Linux;

// An open login answers status=blocked with its session: first-run setup keeps reading it, a closed one is left alone.
public sealed class AuthBlockedPollingTests
{
    [Theory]
    [InlineData("\"s1\"", true)]
    [InlineData("null", false)]
    public Task FirstRunSetupPollsAnOpenBlockedLogin(string session, bool polls) => Ui.Run(() =>
    {
        var state = JsonSerializer.Deserialize<SetupState>("""{"phase":"authenticate","harness":"claude","complete":false,"guideBotId":"bot-guide","harnesses":[{"id":"claude","name":"Claude"}],"auth":{"status":"blocked","input_required":true,"session_id":SESSION,"terminal":{"screen":">","cols":80,"rows":24,"seq":1,"alive":true,"redacted":false}}}""".Replace("SESSION", session).Replace("\"alive\":true", polls ? "\"alive\":true" : "\"alive\":false"), BellApi.Json)!;
        using var view = new OnboardingView(new SetupApi(new BellApi(new("http://localhost/"))), state, _ => Task.CompletedTask, () => { });
        Assert.Equal(polls, view.Polling);
        return Task.CompletedTask;
    });
}
