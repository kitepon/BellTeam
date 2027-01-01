using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Threading;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// Claude's 1st/2nd accounts (W-MAC row 12). Contract: docs/architecture/modules/execution/harness-accounts.md.
public sealed class HarnessAccountsTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-11-08T05:00:00Z"); // 14:00 JST
    private const string Both = """
        {"harnesses":[{"harness":"claude","slots":[
          {"slot":"1st","loggedIn":true,"label":"first@example.com","history":"shared","limits":[{"scope":"fable","since":"2026-11-08T04:00:00Z","resetAt":"2026-11-08T14:00:00Z","resetSource":"message"}],"seats":["bot-bell","bot-two"]},
          {"slot":"2nd","loggedIn":false,"label":null,"history":"separate","limits":[],"seats":[]}],
          "allLimited":[]}],"rules":[{"harness":"claude","modelPrefix":"claude-fable","slot":"2nd"}]}
        """;
    private const string AllLimited = """
        {"harnesses":[{"harness":"claude","slots":[
          {"slot":"1st","loggedIn":true,"label":"a@example.com","history":"shared","limits":[{"scope":"all","since":"2026-11-08T04:00:00Z","resetAt":"2026-11-09T23:00:00Z","resetSource":"usage"}],"seats":["bot-bell"]},
          {"slot":"2nd","loggedIn":true,"label":"b@example.com","history":"shared","limits":[{"scope":"all","since":"2026-11-08T04:30:00Z","resetAt":null,"resetSource":null}],"seats":[]}],
          "allLimited":[{"scope":"all","earliestResetAt":"2026-11-08T08:00:00Z"}]}],"rules":[]}
        """;

    [Fact]
    public async Task ReadsPerScopeLimitsAndAllLimitedArrays()
    {
        using var api = new BellApi(new("http://localhost/"), new StubHandler((request, _) => { Assert.Equal("/api/accounts?limitScopes=exact", request.RequestUri!.PathAndQuery); Assert.Equal(HttpMethod.Get, request.Method); return Task.FromResult(StubHandler.Json(AllLimited)); }));
        var list = (await new HarnessAccountsApi(api).ReadAsync())!;
        var claude = list.Claude!; Assert.Equal(["1st", "2nd"], claude.Slots.Select(slot => slot.Slot));
        Assert.Equal(new AccountLimit("all", "2026-11-08T04:00:00Z", "2026-11-09T23:00:00Z", "usage"), claude.Slots[0].Limits.Single());
        Assert.Null(claude.Slots[1].Limits.Single().ResetAt);
        Assert.Equal(new AccountAllLimited("all", "2026-11-08T08:00:00Z"), claude.AllLimited.Single());
    }

    [Fact]
    public void ScopeRecoveryUsesTheDeviceTimeZoneAndCurrentLanguage()
    {
        var previous = System.Globalization.CultureInfo.CurrentUICulture;
        try
        {
            System.Globalization.CultureInfo.CurrentUICulture = new("en");
            var local = new DateTimeOffset(2026, 12, 10, 7, 0, 0, TimeSpan.Zero).ToLocalTime();
            Assert.Equal($"All Models · Resets at {local.ToString("M/d/yyyy h:mm tt", System.Globalization.CultureInfo.GetCultureInfo("en"))}",
                AccountText.ScopedLimitText(new("all", null, "2026-12-10T07:00:00Z", null)));
            Assert.Equal("Third-party models · Reset time unknown", AccountText.ScopedLimitText(new("third_party", null, null, null)));
        }
        finally { System.Globalization.CultureInfo.CurrentUICulture = previous; }
    }

    [Theory]
    [InlineData(HttpStatusCode.OK, "{\"slot\":\"2nd\",\"clearedScopes\":[],\"limits\":[{\"scope\":\"sonnet\",\"limitId\":\"new\"}]}")]
    [InlineData(HttpStatusCode.NotFound, "{\"error\":\"NOT_FOUND\"}")]
    [InlineData(HttpStatusCode.BadRequest, "{\"error\":\"ACCOUNT_LIMIT_RESET_INVALID\"}")]
    public async Task ResetSendsOnlyTheConfirmedObservationsOnce(HttpStatusCode status, string response)
    {
        var calls = 0;
        using var api = new BellApi(new("http://localhost/"), new StubHandler(async (request, token) =>
        {
            calls++;
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal("/api/accounts/claude/2nd/limits/reset?limitScopes=exact", request.RequestUri!.PathAndQuery);
            Assert.Equal("""{"observedLimits":[{"scope":"sonnet","limitId":"opaque"}]}""", await request.Content!.ReadAsStringAsync(token));
            return StubHandler.Json(response, status);
        }));
        var slot = JsonSerializer.Deserialize<AccountSlot>("""{"slot":"2nd","limits":[{"scope":"sonnet","limitId":"opaque"},{"scope":"all"}]}""", BellApi.Json)!;
        var pending = new HarnessAccountsApi(api).ResetLimitsAsync(slot.Slot, slot.ObserveLimits());
        if (status == HttpStatusCode.BadRequest)
        {
            var error = await Assert.ThrowsAsync<BellApiException>(() => pending);
            Assert.Equal("ACCOUNT_LIMIT_RESET_INVALID", error.Code);
        }
        else if (status == HttpStatusCode.NotFound) Assert.Null(await pending);
        else
        {
            var result = Assert.IsType<AccountLimitResetResult>(await pending);
            Assert.Equal("2nd", result.Slot);
            Assert.Empty(result.ClearedScopes);
            Assert.Equal("new", Assert.Single(result.Limits).LimitId);
        }
        Assert.Equal(1, calls);
    }

    [Fact]
    public async Task RemovingALoginDeletesTheSlotRouteAndOnlyAn404MeansAnOlderServer()
    {
        string? seen = null;
        using var ok = new BellApi(new("http://localhost/"), new StubHandler((request, _) => { seen = request.Method + " " + request.RequestUri!.AbsolutePath; return Task.FromResult(StubHandler.Json("""{"harness":"claude","slot":"2nd","loggedIn":false}""")); }));
        Assert.True(await AccountLogin.RemoveAsync(ok, "2nd"));
        Assert.Equal("DELETE /api/accounts/claude/2nd/login", seen);
        foreach (var (status, older) in new[] { (HttpStatusCode.NotFound, true), (HttpStatusCode.Forbidden, false), (HttpStatusCode.BadRequest, false) })
        {
            using var api = new BellApi(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(StubHandler.Json(status == HttpStatusCode.NotFound ? """{"error":"NOT_FOUND"}""" : """{"error":"ACCOUNT_OWNER_REQUIRED"}""", status))));
            if (older) Assert.False(await AccountLogin.RemoveAsync(api, "1st")); else await Assert.ThrowsAsync<BellApiException>(() => AccountLogin.RemoveAsync(api, "1st"));
        }
    }

    [Fact]
    public async Task OnlyA404MeansAnOlderServerAndEveryOtherFailureThrows()
    {
        foreach (var (status, older) in new[] { (HttpStatusCode.NotFound, true), (HttpStatusCode.InternalServerError, false), (HttpStatusCode.Forbidden, false), (HttpStatusCode.BadRequest, false) })
        {
            using var api = new BellApi(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(StubHandler.Json("""{"error":"NOT_FOUND"}""", status))));
            var read = new HarnessAccountsApi(api).ReadAsync();
            if (older) Assert.Null(await read); else await Assert.ThrowsAsync<BellApiException>(() => read);
        }
        using var broken = new BellApi(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(StubHandler.Json("""{"harnesses":"x"}"""))));
        await Assert.ThrowsAnyAsync<Exception>(() => new HarnessAccountsApi(broken).ReadAsync());
    }

    [Fact]
    public async Task SlotRidesTheQueryOfEveryAuthRequestAndNeverTheBody()
    {
        var seen = new List<(HttpMethod Method, string Url, string Body)>();
        using var api = new BellApi(new("http://localhost/"), new StubHandler(async (request, token) =>
        {
            seen.Add((request.Method, request.RequestUri!.PathAndQuery, request.Content is null ? "" : await request.Content.ReadAsStringAsync(token)));
            return StubHandler.Json("""{"harness":"claude","slot":"2nd","account_label":"b@example.com","auth":{"status":"waiting","input_required":true}}""");
        }));
        var auth = new HarnessAuthenticationApi(api);
        var status = await auth.StatusAsync("claude", slot: "2nd"); Assert.Equal("2nd", status.Slot); Assert.Equal("b@example.com", status.AccountLabel);
        await auth.StartAsync("claude", slot: "2nd"); await auth.InputAsync("claude", "x", null, slot: "2nd"); await auth.CancelAsync("claude", slot: "2nd");
        Assert.All(seen, call => Assert.EndsWith("?slot=2nd", call.Url));
        Assert.Equal(["/api/harness-auth/claude?slot=2nd", "/api/harness-auth/claude/start?slot=2nd", "/api/harness-auth/claude/input?slot=2nd", "/api/harness-auth/claude/cancel?slot=2nd"], seen.Select(call => call.Url));
        Assert.DoesNotContain("slot", seen[2].Body); Assert.Equal("{}", seen[1].Body);
        seen.Clear();
        await auth.StatusAsync("claude"); await auth.StartAsync("claude", slot: "1st"); await auth.StatusAsync("codex");
        Assert.Equal(["/api/harness-auth/claude", "/api/harness-auth/claude/start", "/api/harness-auth/codex"], seen.Select(call => call.Url));
    }

    [Fact]
    public void LimitTimesAreShownInJstWithTheDateOnlyWhenNotToday()
    {
        Assert.Equal("23:00", AccountText.ResetTime("2026-11-08T14:00:00Z", Now));       // 23:00 JST, same JST day as 14:00 JST now
        Assert.Equal("11/9 08:00", AccountText.ResetTime("2026-11-08T23:00:00Z", Now));   // 08:00 JST the next day
        Assert.Equal("11/9 00:30", AccountText.ResetTime("2026-11-08T15:30:00Z", Now));    // 00:30 JST crosses midnight: dated
        Assert.Null(AccountText.ResetTime(null, Now)); Assert.Null(AccountText.ResetTime("not a time", Now));
        Assert.Equal("上限中 (23:00に解除)", AccountText.LimitText("all", "2026-11-08T14:00:00Z", Now));
        Assert.Equal("Fableのみ上限中 (23:00に解除)", AccountText.LimitText("fable", "2026-11-08T14:00:00Z", Now));
        Assert.Equal("Opusのみ上限中 (11/9 08:00に解除)", AccountText.LimitText("opus", "2026-11-08T23:00:00Z", Now));
        Assert.Equal("上限中 (解除時刻不明)", AccountText.LimitText("all", null, Now));
        Assert.Equal("Fableのみ上限中 (解除時刻不明)", AccountText.LimitText("fable", null, Now));
    }

    [Fact]
    public void BannerAppearsOnlyWhenAllLimitedIsNotEmpty()
    {
        static AccountsResponse Parse(string json) => JsonSerializer.Deserialize<AccountsResponse>(json, BellApi.Json)!;
        Assert.Empty(AccountText.BannerTexts(Parse(Both), Now));
        Assert.Equal(["両方のアカウントで上限中 (17:00に解除)"], AccountText.BannerTexts(Parse(AllLimited), Now));
        Assert.Empty(AccountText.BannerTexts(null, Now));
        Assert.Equal(["両方のアカウントでFableのみ上限中 (解除時刻不明)"], AccountText.BannerTexts(Parse(Both.Replace("\"allLimited\":[]", "\"allLimited\":[{\"scope\":\"fable\",\"earliestResetAt\":null}]")), Now));
    }

    [Fact]
    public void SlotLinesComeFromTheList()
    {
        var list = JsonSerializer.Deserialize<AccountsResponse>(Both, BellApi.Json)!;
        var first = list.Claude!.Slots[0]; var second = list.Claude.Slots[1];
        Assert.Equal("first@example.com", AccountText.Login(first)); Assert.Equal("Fableのみ上限中 (23:00に解除)", AccountText.LimitText(first.Limits[0].Scope, first.Limits[0].ResetAt, Now));
        // settings-user-flow B20: a count, never the names.
        Assert.Equal("2人が使用", AccountText.SeatsCount(first)); Assert.Equal("0人が使用", AccountText.SeatsCount(second));
        // Mac f37b05a4: the name only when sent.
        Assert.Null(AccountText.Login(second));
        Assert.Null(AccountText.Login(new AccountSlot { Slot = "2nd", LoggedIn = true }));
        Assert.Equal(("1つ目のアカウント", "2つ目のアカウント"), (AccountText.SlotName("1st"), AccountText.SlotName("2nd")));
        // B19: one limit line; the 2nd is not logged in here, so nothing runs on it instead.
        Assert.Equal("Fableが上限中・23:00に戻ります", AccountText.LimitLine(list.Claude, first, Now)); Assert.Null(AccountText.LimitLine(list.Claude, second, Now));
        // #1117: counted from each bot's own account, so 1つ目 + 2つ目 = the AI's members; an older body (no account anywhere) gives null.
        SeatAccount?[] seats = [new("claude", "1st"), new("claude", "2nd"), new("claude", "1st"), null, new("codex", null)];
        Assert.Equal((2, 1), (AccountText.SlotUsers(seats, "claude", "1st"), AccountText.SlotUsers(seats, "claude", "2nd")));
        Assert.Null(AccountText.SlotUsers([null, null], "claude", "1st"));
        Assert.Equal(("いま2人がこのアカウントで動いています", "いまこのアカウントで動いているメンバーはいません"), (AccountText.SlotUsersLine(2), AccountText.SlotUsersLine(0)));
    }

    [Fact]
    public void MemberCardSlotTextIsAbsentWhenTheServerSendsNoAccount()
    {
        Bot Parse(string extra) => JsonSerializer.Deserialize<Bot>($$"""{"id":"b","name":"n","displayName":"n"{{extra}}}""", BellApi.Json)!;
        Assert.Null(Parse("").Account); Assert.Null(AccountText.SeatText(Parse("").Account));
        Assert.Null(AccountText.SeatText(Parse(""","account":null""").Account));
        Assert.Equal("2ndアカウント", AccountText.SeatText(Parse(""","account":{"harness":"claude","slot":"2nd","preferredSlot":"1st"}""").Account));
        Assert.Equal("1stアカウント", AccountText.SeatText(Parse(""","account":{"harness":"claude","slot":"1st","preferredSlot":"2nd"}""").Account));
        Assert.Null(AccountText.SeatText(Parse(""","account":{"harness":"codex","slot":"1st","preferredSlot":"1st"}""").Account));
        Assert.Null(AccountText.SeatText(Parse(""","account":{"harness":"claude","slot":"3rd","preferredSlot":"1st"}""").Account));
    }

    [Fact]
    public void MemberCardRowShowsTheSeatSlotAndRefreshesWhenItMoves()
    {
        RunSta(() =>
        {
            var account = ""","account":{"harness":"claude","slot":"2nd","preferredSlot":"2nd"}""";
            using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler((request, _) => Task.FromResult(StubHandler.Json(request.RequestUri!.AbsolutePath switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => $$"""{"bots":[{"id":"one","name":"ユキ","displayName":"ユキ","harness":"claude"{{account}}}]}""",
                "/api/owner" => ApiTests.Owner, "/api/rooms" => """{"rooms":[]}""", "/api/queue" => ApiTests.EmptyQueue, _ => ApiTests.Page
            })))));
            Await(workspace.ConnectAsync("http://localhost", listen: false)); var view = new ProfileView { Workspace = workspace };
            Await(workspace.SelectAsync(workspace.Entries[0]));
            // Mac #1124: the slot is a badge on the AI card (automation id bot-account-slot), named as on the settings rows.
            string? Slot() => Descendants<Border>(view).Where(item => System.Windows.Automation.AutomationProperties.GetAutomationId(item) == "bot-account-slot").Select(item => System.Windows.Automation.AutomationProperties.GetName(item)).SingleOrDefault();
            Assert.Equal("2つ目のアカウント", Slot());
            account = ""","account":{"harness":"claude","slot":"1st","preferredSlot":"2nd"}"""; Await(workspace.RefreshManagementAsync()); Pump();
            Assert.Equal("1つ目のアカウント", Slot());
            account = ""; Await(workspace.RefreshManagementAsync()); Pump();
            Assert.Null(Slot());
        });
    }

    // ---- the AIの認証 card ----
    private static Workspace Server(Func<HttpRequestMessage, string, Task<HttpResponseMessage>> accounts, List<string> posts, bool antigravity = false, bool allHarnesses = false)
        => new(origin => new BellApi(origin, new StubHandler(async (request, token) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (request.Method == HttpMethod.Post) { var body = await request.Content!.ReadAsStringAsync(token); posts.Add(path + request.RequestUri.Query + " " + body); return await accounts(request, body); }
            if (path.StartsWith("/api/accounts")) return await accounts(request, "");
            return StubHandler.Json(path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => ApiTests.Bots, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, "/api/owner" => ApiTests.Owner,
                "/api/harness-auth" => """{"harnesses":[{"id":"codex","name":"Codex","members":2,"startWarning":null},{"id":"claude","name":"Claude","members":1,"startWarning":null}"""
                    + (antigravity ? """,{"id":"antigravity","name":"Antigravity","members":3,"startWarning":null}""" : "")
                    + (allHarnesses ? """,{"id":"grok","name":"Grok"},{"id":"cursor","name":"Cursor"}""" : "") + "]}",
                "/api/harness-auth/claude" => """{"harness":"claude","slot":"1st","auth":{"status":"authenticated","input_required":false}}""",
                "/api/harness-auth/antigravity" => """{"harness":"antigravity","auth":{"status":"authenticated","input_required":false}}""",
                "/api/harness-auth/codex" => """{"harness":"codex","auth":{"status":"authenticated","input_required":false}}""",
                _ => ApiTests.Page
            });
        })));
    [Fact]
    public void TheOpenCodeKeyCardDoesNotWaitForTheAiRows()
    {
        RunSta(() =>
        {
            var never = new TaskCompletionSource<HttpResponseMessage>();
            using var workspace = new Workspace(address => new BellApi(address, new StubHandler((request, token) => request.RequestUri!.AbsolutePath switch
            {
                "/api/harness-auth" => never.Task.WaitAsync(token),
                "/api/settings" => Task.FromResult(StubHandler.Json("""{"settings":[{"id":"openCodeCredit","title":"OpenCodeでGemini APIキーを使う","enabled":false,"status":"disabled","fields":[]}]}""")),
                var path => Task.FromResult(StubHandler.Json(path switch
                {
                    "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => ApiTests.Bots, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, "/api/owner" => ApiTests.Owner,
                    _ => ApiTests.Page
                }))
            })));
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var window = new SettingsWindow(workspace);
            var shown = window.InitializeAsync(SettingsPage.Ai);
            for (var i = 0; i < 200 && !Texts(window).Contains("OpenCodeでGemini APIキーを使う"); i++) { Pump(); Thread.Sleep(5); }
            Assert.Contains("OpenCodeでGemini APIキーを使う", Texts(window));
            Assert.False(shown.IsCompleted);
            window.Close();
        });
    }
    private static SettingsWindow OpenCard(Workspace workspace) { Await(workspace.ConnectAsync("http://localhost", listen: false)); var window = new SettingsWindow(workspace); Await(window.InitializeAsync(SettingsPage.Ai)); Pump(); return window; }
    private static string[] Texts(DependencyObject root) => Descendants<TextBlock>(root).Select(text => text.Text).ToArray();

    [Fact]
    public void CardShowsBothSlotRowsAndTheBannerWithoutAnyRuleSwitch()
    {
        RunSta(() =>
        {
            var posts = new List<string>();
            using var workspace = Server((request, _) => Task.FromResult(request.Method == HttpMethod.Get ? StubHandler.Json(AllLimited) : StubHandler.Json("""{"rules":[]}""")), posts);
            var window = OpenCard(workspace); var texts = Texts(window);
            Assert.Contains("1つ目のアカウント", texts); Assert.Contains("2つ目のアカウント", texts); Assert.DoesNotContain("Fableを2ndアカウントで使う", texts);   // Owner ruling 2026-11-09: limits alone pick the slot
            // settings-user-flow B19/B20: a count instead of names; the e-mail only on the login screen.
            Assert.DoesNotContain("a@example.com", texts); Assert.DoesNotContain(texts, text => text.StartsWith("使用中: ")); Assert.Contains("1人が使用", texts); Assert.DoesNotContain(texts, text => text.StartsWith("状態"));
            Assert.Contains(texts, text => text.StartsWith("\u26A0 1つ目と2つ目のアカウントがどちらも上限中です（"));
            var claude = JsonSerializer.Deserialize<AccountsResponse>(AllLimited, BellApi.Json)!.Claude!;
            foreach (var limit in claude.Slots.SelectMany(slot => slot.Limits)) Assert.Contains(AccountText.ScopedLimitText(limit), texts);
            // B18: a row that works has its badge and chevron only, no filled button.
            Assert.Equal(5, Descendants<TextBlock>(window).Count(text => text.Text == "認証済み")); // the three rows, the page head and the AIの認証 list row
            Assert.DoesNotContain(Descendants<Button>(window), button => button.Content as string is "認証し直す" or "認証する" && button.Visibility == Visibility.Visible);
            Assert.Empty(posts); window.Close();
        });
    }

    [Fact]
    public void ResetActionIsOnlyAvailableOnTheSlotWithAnObservedLimitId()
    {
        RunSta(() =>
        {
            var posts = new List<string>();
            var list = Both.Replace("\"scope\":\"fable\"", "\"scope\":\"fable\",\"limitId\":\"listed\"", StringComparison.Ordinal);
            using var workspace = Server((_, _) => Task.FromResult(StubHandler.Json(list)), posts);
            var window = OpenCard(workspace);
            var reset = Assert.Single(Descendants<Button>(window), button => (button.Content as string) == AppStrings.ClaudeReset_Action);
            Assert.Equal("claude-limit-reset-1st", System.Windows.Automation.AutomationProperties.GetAutomationId(reset));
            Assert.Empty(posts);
            window.Close();
        });
    }

    [Fact]
    public void AntigravityLimitShowsItsLineAndResetPostsTheObservedLimitOnce()
    {
        RunSta(() =>
        {
            var posts = new List<string>(); var cleared = false;
            using var workspace = Server((request, _) =>
            {
                if (request.Method == HttpMethod.Post) { cleared = true; return Task.FromResult(StubHandler.Json("""{"slot":"1st","clearedScopes":["all"],"limits":[]}""")); }
                return Task.FromResult(StubHandler.Json(cleared
                    ? """{"harnesses":[{"harness":"antigravity","slots":[{"slot":"1st","loggedIn":null,"limits":[]}],"allLimited":[]}]}"""
                    : """{"harnesses":[{"harness":"antigravity","slots":[{"slot":"1st","loggedIn":null,"limits":[{"scope":"all","resetAt":"2026-12-04T12:00:00Z","resetSource":"assumed","limitId":"L1"}]}],"allLimited":[]}]}"""));
            }, posts, antigravity: true);
            var window = OpenCard(workspace);
            try
            {
                new System.Windows.Interop.WindowInteropHelper(window).EnsureHandle();
                var limit = AccountText.ScopedLimitText(new("all", null, "2026-12-04T12:00:00Z", "assumed"));
                Assert.Contains(limit, Texts(window));
                var reset = Assert.Single(Descendants<Button>(window), button => System.Windows.Automation.AutomationProperties.GetAutomationId(button) == "antigravity-limit-reset");
                Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => window.OwnedWindows.OfType<ConfirmationWindow>().Single().DialogResult = true));
                reset.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent)); Pump();
                Assert.Equal(["/api/accounts/antigravity/1st/limits/reset?limitScopes=exact {\"observedLimits\":[{\"scope\":\"all\",\"limitId\":\"L1\"}]}"], posts);
                Assert.DoesNotContain(limit, Texts(window));
                Assert.DoesNotContain(Descendants<Button>(window), button => System.Windows.Automation.AutomationProperties.GetAutomationId(button) == "antigravity-limit-reset");
            }
            finally { window.Close(); }
        });
    }

    [Fact]
    public void EachHarnessShowsEveryScopeAndCursorResetKeepsExactScopeIds()
    {
        RunSta(() =>
        {
            var posts = new List<string>();
            var cleared = false;
            const string exact = """
                {"harnesses":[
                  {"harness":"claude","slots":[{"slot":"1st","limits":[{"scope":"opus","limitId":"c1"},{"scope":"sonnet","limitId":"c2"}]},{"slot":"2nd","limits":[{"scope":"haiku","limitId":"c3"}]}]},
                  {"harness":"antigravity","slots":[{"slot":"1st","limits":[{"scope":"third_party","limitId":"a1"}]}]},
                  {"harness":"codex","slots":[{"slot":"1st","limits":[{"scope":"all","limitId":"x1"}]}]},
                  {"harness":"grok","slots":[{"slot":"1st","limits":[{"scope":"fast","limitId":"g1"}]}]},
                  {"harness":"cursor","slots":[{"slot":"1st","limits":[{"scope":"other_models:cursor-sonnet","limitId":"m1"},{"scope":"other_models:cursor-opus","limitId":"m2","resetAt":"2026-12-10T07:00:00Z"}]}]}
                ]}
                """;
            using var workspace = Server((request, _) =>
            {
                Assert.Equal("?limitScopes=exact", request.RequestUri!.Query);
                if (request.Method == HttpMethod.Post)
                {
                    cleared = true;
                    return Task.FromResult(StubHandler.Json("""{"slot":"1st","clearedScopes":["other_models:cursor-sonnet","other_models:cursor-opus"],"limits":[]}"""));
                }
                return Task.FromResult(StubHandler.Json(cleared
                    ? """{"harnesses":[{"harness":"claude","slots":[{"slot":"1st"},{"slot":"2nd"}]}]}"""
                    : exact));
            }, posts, antigravity: true, allHarnesses: true);
            var window = OpenCard(workspace);
            try
            {
                var list = JsonSerializer.Deserialize<AccountsResponse>(exact, BellApi.Json)!;
                var texts = Texts(window);
                foreach (var limit in list.Harnesses.SelectMany(harness => harness.Slots).SelectMany(slot => slot.Limits))
                    Assert.Contains(AccountText.ScopedLimitText(limit), texts);
                var buttons = Descendants<Button>(window).Where(button => Equals(button.Content, AppStrings.ClaudeReset_Action)).ToArray();
                Assert.Equal(6, buttons.Length);
                var cursorReset = Assert.Single(buttons, button => System.Windows.Automation.AutomationProperties.GetAutomationId(button) == "cursor-limit-reset-1st");
                new System.Windows.Interop.WindowInteropHelper(window).EnsureHandle();
                Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => window.OwnedWindows.OfType<ConfirmationWindow>().Single().DialogResult = true));
                cursorReset.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
                Pump();
                Assert.Equal(["/api/accounts/cursor/1st/limits/reset?limitScopes=exact {\"observedLimits\":[{\"scope\":\"other_models:cursor-sonnet\",\"limitId\":\"m1\"},{\"scope\":\"other_models:cursor-opus\",\"limitId\":\"m2\"}]}"], posts);
                Assert.DoesNotContain(Descendants<Button>(window), button => Equals(button.Content, AppStrings.ClaudeReset_Action));
            }
            finally { window.Close(); }
        });
    }

    [Fact]
    public void SuccessfulResetRemainsVisibleWhenTheListRefreshFails()
    {
        RunSta(() =>
        {
            var posts = new List<string>();
            var list = Both.Replace("\"scope\":\"fable\"", "\"scope\":\"fable\",\"limitId\":\"listed\"", StringComparison.Ordinal);
            var failRefresh = false;
            using var workspace = Server((request, _) =>
            {
                if (request.Method == HttpMethod.Post)
                {
                    failRefresh = true;
                    return Task.FromResult(StubHandler.Json("""{"slot":"1st","clearedScopes":["fable"],"limits":[]}"""));
                }
                return Task.FromResult(failRefresh
                    ? StubHandler.Json("""{"error":"TEMPORARY_FAILURE"}""", HttpStatusCode.ServiceUnavailable)
                    : StubHandler.Json(list));
            }, posts);
            var window = OpenCard(workspace);
            try
            {
                new System.Windows.Interop.WindowInteropHelper(window).EnsureHandle();
                var reset = Descendants<Button>(window).Single(button => (button.Content as string) == AppStrings.ClaudeReset_Action);
                Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() =>
                    window.OwnedWindows.OfType<ConfirmationWindow>().Single().DialogResult = true));
                reset.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
                Pump();
                Assert.Contains(AppStrings.ClaudeReset_Updated(1, 0), Texts(window));
                Assert.Contains(Texts(window), text => text.Contains(AppStrings.Audit_GenericError, StringComparison.Ordinal)); Assert.DoesNotContain(Texts(window), text => text.Contains("TEMPORARY_FAILURE", StringComparison.Ordinal));
                Assert.Single(posts);

                failRefresh = false;
                var retry = Descendants<Button>(window).Single(button => (button.Content as string) == "一覧を更新");
                retry.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));
                Pump();
                Assert.Contains(AppStrings.ClaudeReset_Updated(1, 0), Texts(window));
                Assert.DoesNotContain(Texts(window), text => text.Contains("TEMPORARY_FAILURE", StringComparison.Ordinal));
                Assert.Single(posts);
            }
            finally { window.Close(); }
        });
    }

    [Fact]
    public void ASlotRowOpensItsLoginAsAPageInTheRightPaneAndBackReturnsToTheList()
    {
        RunSta(() =>
        {
            using var workspace = Server((_, _) => Task.FromResult(StubHandler.Json(AllLimited)), []);
            var window = OpenCard(workspace);
            // settings-user-flow B17 / S7: the item list stays, the login is one card under the account's name, its e-mail and its limit line.
            var row = Descendants<Grid>(window).First(grid => System.Windows.Automation.AutomationProperties.GetName(grid) == "1つ目のアカウント");
            row.RaiseEvent(new System.Windows.Input.MouseButtonEventArgs(System.Windows.Input.Mouse.PrimaryDevice, 0, System.Windows.Input.MouseButton.Left) { RoutedEvent = UIElement.MouseLeftButtonUpEvent }); Pump(); Pump();
            var texts = Texts(window);
            Assert.Contains("Claude 1つ目のアカウント", texts); Assert.Contains("a@example.com", texts); Assert.Contains("認証済みです。", texts);
            Assert.Contains(texts, text => text.StartsWith("⚠ " + AccountText.ScopeLabel("all") + " · "));
            Assert.Equal(SettingsPage.Ai, window.Selected); Assert.Contains("AIの認証と切替", texts);   // the list is still there
            var back = Descendants<Button>(window).Single(button => button.Content as string == "‹ AIの認証と切替");
            back.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent)); Pump(); Pump();
            Assert.DoesNotContain("認証済みです。", Texts(window)); Assert.Contains("2つ目のアカウント", Texts(window)); window.Close();
        });
    }

    [Fact]
    public void OlderServerKeepsTheSingleClaudeRow()
    {
        RunSta(() =>
        {
            using var workspace = Server((_, _) => Task.FromResult(StubHandler.Json("""{"error":"NOT_FOUND"}""", HttpStatusCode.NotFound)), []);
            var window = OpenCard(workspace); var texts = Texts(window);
            Assert.DoesNotContain("1つ目のアカウント", texts); Assert.DoesNotContain("Fableを2ndアカウントで使う", texts); Assert.Contains("Claude", texts);
            Assert.Equal(4, Descendants<TextBlock>(window).Count(text => text.Text == "認証済み")); window.Close(); // two rows, the page head and the list row
        });
    }

    [Fact]
    public void AnotherReadFailureIsAnErrorWithReReadNotTheOldCard()
    {
        RunSta(() =>
        {
            var fail = true;
            using var workspace = Server((_, _) => Task.FromResult(fail ? StubHandler.Json("""{"error":"TEMPORARY_FAILURE"}""", HttpStatusCode.InternalServerError) : StubHandler.Json(Both)), []);
            var window = OpenCard(workspace);
            Assert.Contains(Texts(window), text => text.StartsWith("Claudeのアカウントを確認できませんでした。"));
            Assert.DoesNotContain("1つ目のアカウント", Texts(window));
            Assert.Single(Descendants<TextBlock>(window), text => text.Text == "認証済み"); // Codex only: Claude is not shown as the old row
            fail = false; Descendants<Button>(window).Single(button => button.Content as string == "一覧を更新").RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent)); Pump(); Pump();
            Await(Task.Delay(50)); Pump();
            Assert.Contains("2つ目のアカウント", Texts(window)); window.Close();
        });
    }

    private static IEnumerable<T> Descendants<T>(DependencyObject root) where T : DependencyObject
    {
        if (root is T found) yield return found;
        foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()) foreach (var item in Descendants<T>(child)) yield return item;
    }
    private static void Pump() { var frame = new DispatcherFrame(); Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => frame.Continue = false)); Dispatcher.PushFrame(frame); }
    private static void Await(Task task) { var end = DateTime.UtcNow.AddSeconds(5); while (!task.IsCompleted) { if (DateTime.UtcNow > end) throw new TimeoutException(); Pump(); Thread.Sleep(1); } task.GetAwaiter().GetResult(); }
    private static void RunSta(Action action)
    {
        Exception? failure = null; var thread = new Thread(() => { try { SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher)); action(); } catch (Exception error) { failure = error; } finally { Dispatcher.CurrentDispatcher.InvokeShutdown(); } });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join(); if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
    }

    // ---- Kiro's answers (2026-11-08) ----
    [Fact]
    public async Task AnAppRefusal403IsNotALostSignInButANonJson403Is()
    {
        var signIns = 0;
        using var refused = new BellApi(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(StubHandler.Json("""{"error":"WORK_GRAPH_OWNER_REQUIRED"}""", HttpStatusCode.Forbidden))));
        refused.AuthenticationRequired += () => signIns++;
        var error = await Assert.ThrowsAsync<BellApiException>(() => new HarnessAccountsApi(refused).ReadAsync());
        Assert.Equal("WORK_GRAPH_OWNER_REQUIRED", error.Code); Assert.False(error.RequiresLogin); Assert.Equal(0, signIns);
        using var access = new BellApi(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.Forbidden) { Content = new StringContent("<html>Access denied</html>", System.Text.Encoding.UTF8, "text/html") })));
        access.AuthenticationRequired += () => signIns++;
        var denied = await Assert.ThrowsAsync<BellApiException>(() => new HarnessAccountsApi(access).ReadAsync());
        Assert.True(denied.RequiresLogin); Assert.Equal(1, signIns); Assert.Equal("Cloudflare Accessへログインしてください。", denied.Message);
    }

    [Fact]
    public void TheMemberListShowsTheBothLimitedNoticeOnlyWhileBothAreLimited()
    {
        RunSta(() =>
        {
            var accounts = (HttpStatusCode.OK, AllLimited);
            using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler((request, _) => Task.FromResult(request.RequestUri!.AbsolutePath == "/api/accounts"
                ? StubHandler.Json(accounts.Item2, accounts.Item1)
                : StubHandler.Json(request.RequestUri.AbsolutePath switch
                {
                    "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => ApiTests.Bots,
                    "/api/owner" => ApiTests.Owner, "/api/rooms" => """{"rooms":[]}""", "/api/queue" => ApiTests.EmptyQueue, _ => ApiTests.Page
                })))));
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            Assert.StartsWith("両方のアカウントで上限中", workspace.AccountsBanner);
            accounts = (HttpStatusCode.OK, Both); Await(workspace.RefreshManagementAsync()); Assert.Equal("", workspace.AccountsBanner);
            accounts = (HttpStatusCode.NotFound, """{"error":"NOT_FOUND"}"""); Await(workspace.RefreshManagementAsync()); Assert.Equal("", workspace.AccountsBanner);
            accounts = (HttpStatusCode.OK, AllLimited); Await(workspace.RefreshManagementAsync()); Assert.NotEqual("", workspace.AccountsBanner);
            accounts = (HttpStatusCode.ServiceUnavailable, """{"error":"TEMPORARY"}"""); Await(workspace.RefreshManagementAsync());
            Assert.Equal("", workspace.AccountsBanner); Assert.Null(workspace.ConnectionError);   // an optional notice never fails the list
        });
    }
}
