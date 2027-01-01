using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class SettingsFallbackTests
{
    private const string Path = "/api/settings/rateLimitFallback";
    private const string Original = "6e7ae944-9517-451a-8f84-973428e207ce";
    private const string Next = "c3bc0fda-9833-45d9-9c26-e37788c5c3bc";
    private const string Title = "利用制限時のフォールバック";
    private const string Models = """
        {"models":{
          "claude":{"efforts":["medium"],"models":[{"id":"opus","display_name":"Claude Opus","efforts":["medium"]}]},
          "codex":{"efforts":["high"],"models":[{"id":"sol","display_name":"Codex Sol","efforts":["high"]}]},
          "grok":{"efforts":[],"models":[{"id":"fast","display_name":"Grok Fast","efforts":[]}]}}}
        """;

    [Fact]
    public void ActiveStepSkipsOnlyMatchingLimitsAndRequiresAUsableFallback()
    {
        AccountSlot Slot(string scope, bool? loggedIn = null) => new() { LoggedIn = loggedIn, Limits = [new(scope, null, null, null)] };
        AccountHarness Harness(string name, params AccountSlot[] slots) => new() { Harness = name, Slots = slots };
        var claude = Harness("claude", Slot("sonnet", true), Slot("all", true), new AccountSlot { LoggedIn = false })
            with { KnownLimited = [new("sonnet", null)] };
        var accounts = new AccountsResponse
        {
            Harnesses = [claude, Harness("antigravity", Slot("third_party")), Harness("cursor", Slot("other_models:composer-2")),
                Harness("codex", Slot("all")), Harness("grok", Slot("fast"))]
        };
        var home = new FallbackStep("claude", "claude-sonnet-4-6");
        var thirdParty = new FallbackStep("antigravity", "claude-opus");
        var gemini = new FallbackStep("antigravity", "gemini-3-pro");
        var cursor = new FallbackStep("cursor", "composer-2");
        var codex = new FallbackStep("codex", "gpt-6.2-sol");
        var grok = new FallbackStep("grok", "fast");
        Assert.Equal(5, RateLimitFallback.ActiveStep(new([home, thirdParty, cursor, codex, grok, gemini]), accounts));
        Assert.Equal(1, RateLimitFallback.ActiveStep(new([home, cursor with { Model = "auto" }]), accounts));
        Assert.Null(RateLimitFallback.ActiveStep(new([home, thirdParty, cursor, codex, grok]), accounts));
        Assert.Null(RateLimitFallback.ActiveStep(new([gemini, home]), accounts));
        Assert.Null(RateLimitFallback.ActiveStep(new([home with { Model = "claude-opus" }, gemini]), accounts));
        Assert.Null(RateLimitFallback.ActiveStep(new([home, gemini]), null));
        // OpenCode: a spent trial skips google-ai-plan/* and leaves google/* usable; the API key the other way round.
        var openCode = JsonSerializer.Deserialize<AccountsResponse>("""{"harnesses":[{"harness":"claude","knownLimited":[{"scope":"all"}]},{"harness":"opencode","slots":[{"slot":"1st","limits":[{"scope":"trial"}]}]}]}""", new JsonSerializerOptions(JsonSerializerDefaults.Web))!;
        var trial = new FallbackStep("opencode", "google-ai-plan/gemini-x"); var credit = new FallbackStep("opencode", "google/gemini-x");
        Assert.Equal(2, RateLimitFallback.ActiveStep(new([home, trial, credit]), openCode));
        Assert.Equal(1, RateLimitFallback.ActiveStep(new([home, credit, trial]), openCode));
        // A google/ target the key switch leaves unlisted is skipped by the server, so it is not highlighted; an unread catalog says nothing.
        Dictionary<string, HarnessModels> Catalog(params string[] ids) => new() { ["claude"] = new() { Models = [], Efforts = [] },
            ["opencode"] = new() { Models = [.. ids.Select(id => new ModelChoice { Id = id, Efforts = [] })], Efforts = [] } };
        var spent = new AccountsResponse { Harnesses = [claude with { KnownLimited = [new("all", null)] }] };
        var other = new FallbackStep("codex", "gpt-x");
        Assert.Equal(2, RateLimitFallback.ActiveStep(new([home, credit, other]), spent, Catalog()));
        Assert.Null(RateLimitFallback.ActiveStep(new([home, credit]), spent, Catalog("google-ai-plan/gemini-x")));
        Assert.Equal(1, RateLimitFallback.ActiveStep(new([home, credit, other]), spent, Catalog("google/gemini-y")));
        Assert.Equal(1, RateLimitFallback.ActiveStep(new([home, credit, other]), spent, new Dictionary<string, HarnessModels>()));
        Assert.Equal(("OpenCode", CoreStrings.AccountLimit_Trial), (RateLimitFallback.Label("opencode"), AccountText.ScopeLabel("trial")));
        Assert.Null(RateLimitFallback.ActiveStep(new([home, gemini]), new() { Harnesses = [Harness("claude", Slot("all", false))] }));
    }

    [Fact]
    public void GeminiWebLimitsMatchTheBareModelName()
    {
        var next = new FallbackStep("claude", "claude-opus");
        int? Active(string model, string scope) => RateLimitFallback.ActiveStep(new([new("gemini-web", model), next]),
            new() { Harnesses = [new() { Harness = "gemini-web", Slots = [new() { Limits = [new(scope, null, null, null)] }] }, new() { Harness = "claude", KnownLimited = [] }] });
        Assert.Equal(1, Active("4-carbon", "model:carbon"));
        Assert.Equal(1, Active("4-carbon", "all"));
        Assert.Equal(1, Active("", "all"));
        Assert.Null(Active("4-carbon", "model:neon"));
        Assert.Null(Active("", "model:carbon"));
        Assert.Null(Active("gemini-web", "model:carbon"));
        Assert.Equal("Carbon", AccountText.ScopeLabel("model:carbon"));
    }

    [Fact]
    public void GeminiWebIsAHomeChoiceOnlyAndNeverAFallbackTarget()
    {
        string[] Ids(int index, bool listed, string current) => [.. RateLimitFallback.Choices(index, listed, current).Select(item => item.Id)];
        string[] targets = ["claude", "codex", "grok", "cursor", "antigravity", "opencode"];
        Assert.Equal([.. targets, "gemini-web"], Ids(0, true, "claude"));
        Assert.Equal([.. targets, "gemini-web"], Ids(0, false, "gemini-web"));
        Assert.Equal(targets, Ids(0, false, "claude"));
        Assert.Equal(targets, Ids(1, true, "claude"));
        Assert.Equal("Gemini Web", RateLimitFallback.Label("gemini-web"));
        Assert.Null(RateLimitFallback.ActiveStep(new([new("gemini-web", "4-carbon"), new("claude", "opus")]), new() { Harnesses = [] }));
    }

    [Fact]
    public void AGeminiWebHomeIsShownByNameAndCannotBeMovedIntoATarget()
    {
        RunSta(() =>
        {
            var server = new Fixture { Record = new(Original, [new([new("gemini-web", "4-carbon"), new("claude", "opus")])]) };
            using var workspace = server.Workspace();
            var settings = OpenSettings(workspace);
            try
            {
                Click(settings, Title);
                Assert.Contains(Texts(settings), text => text.StartsWith("Gemini Web · ", StringComparison.Ordinal));
                Click(settings, "編集");
                var pickers = Controls<ComboBox>(settings).ToArray();
                Assert.Equal("gemini-web", pickers[0].SelectedValue);
                Assert.Equal(7, pickers[0].Items.Count);
                Assert.Equal(6, pickers[3].Items.Count);
                Assert.DoesNotContain(Controls<Button>(settings), button => (Equals(button.Content, "上へ移動") || Equals(button.Content, "下へ移動")) && button.IsEnabled);
            }
            finally { settings.Close(); }
        });
    }

    [Theory]
    [InlineData("", null, null)]
    [InlineData(",\"knownLimited\":[]", null, 1)]
    [InlineData(",\"knownLimited\":[{\"scope\":\"opus\",\"resetAt\":null}]", 1, 2)]
    [InlineData(",\"knownLimited\":[{\"scope\":\"sonnet\",\"resetAt\":null}]", null, 1)]
    [InlineData(",\"knownLimited\":[{\"scope\":\"all\",\"resetAt\":\"2026-12-09T10:00:00Z\"}]", 1, 2)]
    public void ClaudeHighlightUsesExecutionEligibility(string projection, int? claudeHome, int? claudeFallback)
    {
        var accounts = JsonSerializer.Deserialize<AccountsResponse>($$"""
            {"harnesses":[
              {"harness":"claude","allLimited":[{"scope":"all"}],"slots":[
                {"slot":"1st","loggedIn":false,"limits":[{"scope":"all","limitId":"legacy-1st"}]}
              ]{{projection}}},
              {"harness":"codex","slots":[{"slot":"1st","limits":[{"scope":"all"}]}]}
            ]}
            """, BellApi.Json);
        var claude = new FallbackStep("claude", "Claude-Opus");
        var codex = new FallbackStep("codex", "sol");
        var grok = new FallbackStep("grok", "fast");

        Assert.Equal(claudeHome, RateLimitFallback.ActiveStep(new([claude, grok]), accounts));
        Assert.Equal(claudeFallback, RateLimitFallback.ActiveStep(new([codex, claude, grok]), accounts));
    }

    [Fact]
    public void PatternCardHighlightsOnlyTheUsableFallbackModelRow()
    {
        RunSta(() =>
        {
            var server = new Fixture
            {
                Record = new(Original, [new([new("claude", "opus"), new("codex", "sol"), new("grok", "fast")])]),
                Accounts = """{"harnesses":[{"harness":"claude","knownLimited":[{"scope":"opus","resetAt":null}],"slots":[{"slot":"1st","loggedIn":true,"limits":[{"scope":"opus"}]}]},{"harness":"codex","slots":[{"slot":"1st","limits":[{"scope":"all"}]}]}]}"""
            };
            using var workspace = server.Workspace();
            var settings = OpenSettings(workspace);
            try
            {
                Click(settings, Title);
                IEnumerable<Border> Highlights() => Controls<Border>(settings)
                    .Where(row => System.Windows.Automation.AutomationProperties.GetAutomationId(row) == "fallback-active-step");
                var highlight = Assert.Single(Highlights());
                Assert.Contains("Grok · Grok Fast", Texts(highlight));
                Assert.NotNull(highlight.Background);
                Assert.True(highlight.BorderThickness.Left > 0);
                Assert.Contains(Controls<TextBlock>(highlight), text => text.FontWeight == FontWeights.Bold);

                Click(settings, "‹ AIの認証と切替");
                server.Accounts = """{"harnesses":[]}""";
                Click(settings, Title);
                Assert.Empty(Highlights());
            }
            finally { settings.Close(); }
        });
    }

    [Fact]
    public void SettingsAiSavesTheOrderedDraftAgainstItsRevisionAndReopensIt()
    {
        RunSta(() =>
        {
            var server = new Fixture();
            using var workspace = server.Workspace();
            var settings = OpenSettings(workspace);
            try
            {
                Click(settings, Title);
                Assert.Equal(1, server.Reads);
                Click(settings, "編集");
                Assert.Equal("", Controls<ComboBox>(settings).ElementAt(2).SelectedValue);
                Click(settings, "切り替え先を追加");

                var pickers = Controls<ComboBox>(settings).ToArray();
                pickers[3].SelectedValue = "codex";
                pickers[4].SelectedValue = "sol";
                pickers[5].SelectedValue = "high";
                Click(settings, "適用");
                Click(settings, "下へ移動");
                Assert.Empty(server.Writes);
                Click(settings, "保存");

                var sent = Assert.Single(server.Writes);
                Assert.Equal(Original, sent.GetProperty("expectedRevision").GetString());
                var patterns = sent.GetProperty("patterns");
                Assert.Equal("grok", patterns[0].GetProperty("steps")[0].GetProperty("harness").GetString());
                var steps = patterns[1].GetProperty("steps");
                Assert.False(steps[0].TryGetProperty("reasoningEffort", out _));
                Assert.Equal("codex", steps[1].GetProperty("harness").GetString());
                Assert.Equal("sol", steps[1].GetProperty("model").GetString());
                Assert.Equal("high", steps[1].GetProperty("reasoningEffort").GetString());
                Assert.Contains("保存しました。", Texts(settings));

                Click(settings, "‹ AIの認証と切替");
                Click(settings, Title);
                Assert.Equal(2, server.Reads);
                Assert.Equal(Next, server.Record.Revision);
                Assert.Equal(
                    ["Grok · Grok Fast · すべての思考の深さ", "Claude · Claude Opus · すべての思考の深さ", "Codex · Codex Sol · 高"],
                    Texts(settings).Where(text => text.Contains(" · ")).ToArray());
                Assert.False(FindButton(settings, "保存").IsEnabled);
            }
            finally { settings.Close(); }
        });
    }

    [Fact]
    public void ConflictingSaveKeepsTheDraftAndRequiresAnExplicitOverwrite()
    {
        RunSta(() =>
        {
            var server = new Fixture { Status = HttpStatusCode.Conflict };
            using var workspace = server.Workspace();
            var settings = OpenSettings(workspace);
            try
            {
                Click(settings, Title);
                Click(settings, "下へ移動");
                Click(settings, "保存");
                Assert.Single(server.Writes);
                Assert.Equal(2, server.Reads);
                Assert.Contains("現在サーバーに保存されているパターン", Texts(settings));
                var draft = Assert.Single(Controls<Expander>(settings));
                Assert.Contains("Grok · Grok Fast · すべての思考の深さ", Texts(draft));
                Click(settings, "編集中の設定で上書きする");
                Assert.Equal(2, server.Writes.Count);
                Assert.Equal(Next, server.Writes[1].GetProperty("expectedRevision").GetString());
                Assert.Equal("grok", server.Record.Patterns[0].Steps[0].Harness);
            }
            finally { settings.Close(); }
        });
    }

    [Fact]
    public void AWriteWhoseReplyIsLostIsConfirmedByReadingWithoutAnotherWrite()
    {
        RunSta(() =>
        {
            var server = new Fixture { LoseWriteReply = true };
            using var workspace = server.Workspace();
            var settings = OpenSettings(workspace);
            try
            {
                Click(settings, Title);
                Click(settings, "下へ移動");
                Click(settings, "保存");
                Assert.Single(server.Writes);
                Assert.Equal(2, server.Reads);
                Assert.Contains("保存しました。", Texts(settings));
                Assert.False(FindButton(settings, "保存").IsEnabled);
            }
            finally { settings.Close(); }
        });
    }

    [Fact]
    public void OldServerKeepsAiSettingsUsableWithoutOfferingAWrite()
    {
        RunSta(() =>
        {
            var server = new Fixture { ReadStatus = HttpStatusCode.NotFound };
            using var workspace = server.Workspace();
            var settings = OpenSettings(workspace);
            try
            {
                Click(settings, Title);
                Assert.Equal(1, server.Reads);
                var shown = string.Join("\n", Texts(Assert.Single(Controls<FallbackEditor>(settings))));
                Assert.True(shown.Contains("このサーバーの版ではフォールバックを設定できません。", StringComparison.Ordinal), shown);
                Assert.DoesNotContain(Controls<Button>(settings), button => button.Content is "保存");
                Click(settings, "‹ AIの認証と切替");
                Assert.Equal(SettingsPage.Ai, settings.Selected);
                Assert.True(FindButton(settings, Title).IsEnabled);
                Assert.Empty(server.Writes);
            }
            finally { settings.Close(); }
        });
    }

    [Fact]
    public void LimitsKeepTenPatternsAndFiveStepsEditableWithoutAddingMore()
    {
        RunSta(() =>
        {
            var patterns = Enumerable.Range(1, 10).Select(i => new FallbackPattern(
                [new("claude", $"saved-{i}"), new("codex", "sol"), new("grok", "fast"), new("codex", "sol"), new("grok", "fast")])).ToArray();
            var server = new Fixture { Record = new(Original, patterns) };
            using var workspace = server.Workspace();
            var settings = OpenSettings(workspace);
            try
            {
                Click(settings, Title);
                Assert.False(FindButton(settings, "パターンを追加").IsEnabled);
                Click(settings, "編集");
                Assert.False(FindButton(settings, "切り替え先を追加").IsEnabled);
                var firstModel = Controls<ComboBox>(settings).ElementAt(1);
                Assert.Equal("saved-1", firstModel.SelectedValue);
                Click(settings, "削除");
                Assert.True(FindButton(settings, "切り替え先を追加").IsEnabled);
                Click(settings, "取り消す");

                Click(settings, "削除");
                Click(settings, "パターンを追加");
                Controls<ComboBox>(settings).ElementAt(1).SelectedValue = "opus";
                Click(settings, "適用");
                Assert.False(FindButton(settings, "パターンを追加").IsEnabled);
                Assert.Contains("Claude · Claude Opus · すべての思考の深さ", Texts(settings));
                Assert.Empty(server.Writes);
            }
            finally { settings.Close(); }
        });
    }

    private sealed class Fixture
    {
        public FallbackRecord Record = new(Original,
            [new([new("claude", "opus")]), new([new("grok", "fast")])]);
        public HttpStatusCode Status = HttpStatusCode.OK;
        public HttpStatusCode ReadStatus = HttpStatusCode.OK;
        public bool LoseWriteReply;
        public string Accounts = """{"harnesses":[]}""";
        public List<JsonElement> Writes { get; } = [];
        public int Reads { get; private set; }

        public Workspace Workspace() => new(origin => new BellApi(origin, new StubHandler(HandleAsync)));

        private async Task<HttpResponseMessage> HandleAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == Path)
            {
                if (request.Method == HttpMethod.Get)
                {
                    Reads++;
                    return ReadStatus == HttpStatusCode.OK ? Reply() : StubHandler.Json("""{"error":"NOT_FOUND"}""", ReadStatus);
                }
                Assert.Equal(HttpMethod.Patch, request.Method);
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
                Writes.Add(body.RootElement.Clone());
                if (Status == HttpStatusCode.Conflict)
                {
                    Status = HttpStatusCode.OK;
                    Record = Record with { Revision = Next };
                    return StubHandler.Json("""{"error":"RATE_LIMIT_FALLBACK_REVISION_CONFLICT"}""", HttpStatusCode.Conflict);
                }
                var patterns = body.RootElement.GetProperty("patterns").Deserialize<FallbackPattern[]>(BellApi.Json)!;
                Record = new(Next, patterns);
                if (LoseWriteReply) throw new HttpRequestException("The save reply was lost.");
                return Reply();
            }
            return StubHandler.Json(path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/bots" => ApiTests.Bots,
                "/api/queue" => ApiTests.EmptyQueue,
                "/api/rooms" => ApiTests.Rooms,
                "/api/owner" => ApiTests.Owner,
                "/api/harness-auth" => """{"harnesses":[]}""",
                "/api/accounts" when request.RequestUri.Query == "?limitScopes=exact" => Accounts,
                "/api/models" => Models,
                _ => ApiTests.Page
            });
        }

        private HttpResponseMessage Reply() => StubHandler.Json(JsonSerializer.Serialize(new FallbackResponse(Record), BellApi.Json));
    }

    private static SettingsWindow OpenSettings(Workspace workspace)
    {
        Await(workspace.ConnectAsync("http://localhost", listen: false));
        var settings = new SettingsWindow(workspace);
        Await(settings.InitializeAsync(SettingsPage.Ai));
        return settings;
    }

    private static Button FindButton(DependencyObject view, string label)
        => Controls<Button>(view).First(button => Equals(button.Content, label));

    private static void Click(DependencyObject view, string label)
    {
        var button = Controls<Button>(view).First(button => Equals(button.Content, label) && button.IsEnabled);
        button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Pump();
    }

    private static IEnumerable<string> Texts(DependencyObject view) => Controls<TextBlock>(view).Select(text =>
        new System.Windows.Documents.TextRange(text.ContentStart, text.ContentEnd).Text);

    private static IEnumerable<T> Controls<T>(DependencyObject root) where T : DependencyObject
    {
        if (root is T match) yield return match;
        foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>())
            foreach (var matchChild in Controls<T>(child)) yield return matchChild;
    }

    private static void Pump()
    {
        var frame = new DispatcherFrame();
        Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => frame.Continue = false));
        Dispatcher.PushFrame(frame);
    }

    private static void Await(Task task)
    {
        var deadline = DateTime.UtcNow.AddSeconds(5);
        while (!task.IsCompleted)
        {
            if (DateTime.UtcNow > deadline) throw new TimeoutException();
            Pump();
            Thread.Sleep(1);
        }
        task.GetAwaiter().GetResult();
    }

    private static void RunSta(Action action)
    {
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try
            {
                SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher));
                action();
            }
            catch (Exception error) { failure = error; }
            finally { Dispatcher.CurrentDispatcher.InvokeShutdown(); }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        thread.Join();
        if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
    }
}
