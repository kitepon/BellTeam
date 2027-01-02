using System.Net;
using System.Net.Http;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Tests;

// docs/architecture/app-harness-list.md, the Core rows of "Order and checks".
public sealed class HarnessListTests
{
    private const string Served = """{"harnesses":[{"id":"claude","name":"Claude Code","uses":["member","fallbackHome","later"],"planMode":true,"extra":1},{"id":"zed","name":"Zed","uses":["member","background"],"planMode":false},{"id":"codex","name":"Codex","uses":["member"]},{"name":"no id","uses":["member"]},{"id":"nouses","name":"x"}]}""";
    private static readonly (string, string)[] Today = [("codex", "Codex"), ("claude", "Claude")];
    private static HarnessList Parse(string json) { using var document = JsonDocument.Parse(json); return HarnessList.Parse(document.RootElement.Clone()); }
    private static BellApi Api(Func<HttpResponseMessage> answer) => new(new Uri("http://localhost"), new StubHandler((_, _) => Task.FromResult(answer())));

    [Fact]
    public void AServedListOrdersThePickersByUseAndNamesWhatTheAppDoesNotKnow()
    {
        var list = Parse(Served);
        Assert.Equal([new("claude", "Claude"), new("zed", "Zed"), new("codex", "Codex")], list.Choices(HarnessList.Member, Today, null));
        Assert.Equal([new HarnessChoice("zed", "Zed")], list.Choices(HarnessList.Background, Today, null));
        Assert.True(list.PlanSupported("claude"));
        Assert.False(list.PlanSupported("zed"));
        Assert.True(list.PlanSupported("codex"));
        Assert.Equal("zed", HarnessList.Default(list.Choices(HarnessList.Background, Today, null), "claude"));
    }

    [Fact]
    public void ASavedValueStaysAndOnlyAnIdWithoutARowIsRetired()
    {
        var list = Parse(Served);
        Assert.Equal(new HarnessChoice("codex", "Codex"), list.Choices(HarnessList.Background, Today, "codex")[^1]);
        Assert.Equal(new HarnessChoice("gone", "gone", true), list.Choices(HarnessList.Background, Today, "gone")[^1]);
        Assert.Equal(new HarnessChoice("gone", "gone", true), HarnessList.Unanswered.Choices(HarnessList.Member, Today, "gone")[^1]);
    }

    [Theory]
    [InlineData(404, """{"error":"NOT_FOUND"}""")]
    [InlineData(500, """{"error":"X"}""")]
    [InlineData(200, "<html>")]
    [InlineData(200, """{"items":[]}""")]
    public async Task NoAnswerGivesTheListsOfToday(int status, string body)
    {
        var list = await HarnessList.ReadAsync(Api(() => StubHandler.Json(body, (HttpStatusCode)status)));
        Assert.False(list.Answered);
        Assert.Equal(["codex", "claude"], list.Choices(HarnessList.Member, Today, null).Select(choice => choice.Id));
        Assert.False(list.PlanSupported("grok"));
    }

    [Fact]
    public void WithoutTheListGeminiWebAndOpenCodeNeedTheCatalogOrASavedValue()
    {
        Assert.Equal(["codex", "claude", "grok", "cursor", "antigravity"], SeatControlApi.MemberToday([], "codex").Select(item => item.Id));
        Assert.Equal(["gemini-web", "opencode"], SeatControlApi.MemberToday(["opencode"], "gemini-web").Skip(5).Select(item => item.Id));
    }

    [Theory]
    [InlineData("Stopped by the user", "利用者が止めました")]
    [InlineData("The server restarted while the goal was active", "ゴールの実行中にサーバーが再起動しました")]
    [InlineData("The goal stopped after an error", "エラーのあと、ゴールが止まりました")]
    [InlineData("Not making progress: same step", "進みがありません: same step")]
    [InlineData("The session failed: boom", "セッションが失敗しました: boom")]
    [InlineData("Usage limit reached", "Usage limit reached")]
    public void AnOpenCodeGoalSaysWhyItPaused(string reason, string shown)
    {
        var goal = new OpenCodeGoal("x", "paused", reason, 2, 10);
        Assert.Equal(shown, goal.ReasonText);
        Assert.Equal("10回中2回目", goal.UsageText);
        Assert.True(goal.IsPaused);
    }

    [Fact]
    public void AGoalListWithAnUnknownKindStillShowsTheOthers()
    {
        static string Row(string bot, string goal) => $$"""{"botId":"{{bot}}","availability":"available","capabilities":{"inspect":true,"create":false,"edit":false,"pause":true,"resume":true,"clear":true},"fieldCapabilities":{"create":{"objective":true,"tokenBudget":false,"combined":false},"edit":{"objective":false,"tokenBudget":false,"combined":false} },"goal":{{goal}} }""";
        var open = """{"kind":"opencode-machine","native":{"id":"g","objective":"直す","status":"active","reason":null,"rounds":1,"maxRounds":5,"updatedAt":1}}""";
        using var document = JsonDocument.Parse($$"""{"goals":[{{Row("a", """{"kind":"later-cli"}""")}},{{Row("b", open)}},{"odd":1}]}""");
        var goals = GoalParser.ParseList(document.RootElement);
        Assert.Equal(["a", "b"], goals.Select(goal => goal.BotId));
        Assert.Equal(GoalAvailability.Unavailable, goals[0].Availability);
        Assert.False(goals[0].IsIdle);
        Assert.Equal("直す", goals[1].Goal!.Objective);
        Assert.True(goals[1].CanPause);
    }

    [Fact]
    public async Task SetupOffersTheTwoWaysAndAgreeingSaysTheTermsWereShown()
    {
        var bodies = new List<string>();
        var api = new BellApi(new Uri("http://localhost"), new StubHandler(async (request, token) =>
        {
            bodies.Add(request.RequestUri!.AbsolutePath + (request.Content is { } content ? await content.ReadAsStringAsync(token) : ""));
            return StubHandler.Json("""{"phase":"sign_in","harnesses":[],"complete":false,"startTerms":"terms","auth":{"status":"blocked"}}""");
        }));
        var state = await new SetupApi(api).AgreeAndStartSignInAsync();
        Assert.True(state.OffersTerms);
        Assert.False((state with { Auth = new() { Status = "waiting" } }).OffersTerms);
        Assert.True((state with { Auth = new() { Status = "failed" } }).OffersTerms);
        // Official sign-in in progress keeps "blocked" on an unauthenticated slot: guided UI takes over, not the terms screen.
        var session = new AuthenticationState { Status = "blocked", SessionId = "t1", InputRequired = true, AuthUi = new() { Stage = "paste_code" } };
        Assert.True(session.InProgress);
        Assert.False((state with { Auth = session }).OffersTerms);
        var binding = new AuthenticationBinding("t1", null, "m", "n", "p", 1, "s", 2, "ps");
        var bound = new AuthenticationState { Status = "blocked", AuthUi = new() { Stage = "paste_code", Binding = binding } };
        Assert.True(bound.InProgress);
        Assert.False((state with { Auth = bound }).OffersTerms);
        var liveTerminal = new AuthenticationState { Status = "blocked", Terminal = new(Alive: true) };
        Assert.True(liveTerminal.InProgress);
        Assert.False((state with { Auth = liveTerminal }).OffersTerms);
        var deadTerminal = new AuthenticationState { Status = "blocked", Terminal = new(Alive: false) };
        Assert.False(deadTerminal.InProgress);
        Assert.True((state with { Auth = deadTerminal }).OffersTerms);
        Assert.Contains("""/api/setup/auth/start{"terms_shown":true}""", bodies);
    }

    [Fact]
    public void OnlyAUltraTrialModelCarriesTheTermsNote()
    {
        Assert.True(BackgroundAgentChoices.IsTrial("opencode", "google-ai-plan/x"));
        Assert.False(BackgroundAgentChoices.IsTrial("opencode", "google/x"));
        Assert.False(BackgroundAgentChoices.IsTrial("claude", "google-ai-plan/x"));
    }
}
