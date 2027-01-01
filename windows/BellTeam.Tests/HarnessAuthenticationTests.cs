using System.Net;
using System.Net.Http;
using System.Reflection;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class HarnessAuthenticationTests
{
    private const string Secret = "模擬の認証入力-記録しない";
    private const string Waiting = """{"harness":"codex","auth":{"status":"waiting","url":"https://example.com/login","user_code":"TEST-CODE","input_required":true,"message":"公式サイトで認証してください。"}}""";
    private const string Authenticated = """{"harness":"codex","auth":{"status":"authenticated","input_required":false}}""";
    private static readonly HarnessAuthenticationOption Option = new("codex", "Codex", 3, "始めると今の認証が消えます。");
    [Fact]
    public async Task RoutesFieldsAndCancelNullMatchServer()
    {
        var paths = new Queue<string>(["", "/codex", "/codex/start", "/codex/input", "/codex/input", "/codex/cancel"]);
        using var api = new BellApi(new("http://localhost/"), new StubHandler(async (request, token) =>
        {
            var path = paths.Dequeue(); Assert.Equal("/api/harness-auth" + path, request.RequestUri!.AbsolutePath);
            Assert.Equal(path is "" or "/codex" ? HttpMethod.Get : HttpMethod.Post, request.Method);
            if (path.EndsWith("/input")) { using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token)); Assert.Single(body.RootElement.EnumerateObject()); if (paths.Count == 2) Assert.Equal(Secret, body.RootElement.GetProperty("text").GetString()); else Assert.Equal("Enter", body.RootElement.GetProperty("key").GetString()); }
            return StubHandler.Json(path == "" ? """{"harnesses":[{"id":"codex","name":"Codex","members":3,"startWarning":"認証が消えます。"}]}""" : path.EndsWith("/cancel") ? """{"harness":"codex","auth":null}""" : Waiting);
        }));
        var auth = new HarnessAuthenticationApi(api); var options = (await auth.ListAsync()).Harnesses; Assert.Equal("3人が使用", options[0].UsageText); Assert.True(options[0].NeedsStartConfirmation(null));
        Assert.True((await auth.StatusAsync("codex")).Auth!.InputRequired); await auth.StartAsync("codex"); await auth.InputAsync("codex", Secret, null); await auth.InputAsync("codex", null, "Enter"); Assert.Null((await auth.CancelAsync("codex")).Auth); Assert.Empty(paths);
    }
    [Theory]
    [InlineData(true)] [InlineData(false)]
    public void UnsupportedReloginRemovesStartAndSendsNothing(bool supported)
    {
        Sta(() =>
        {
            var posts = 0;
            using var workspace = CreateWorkspace((request, _) => { if (request.Method == HttpMethod.Post) posts++; return Task.FromResult(StubHandler.Json(Authenticated)); });
            var option = Option with { ReloginSupported = supported };
            var window = new HarnessAuthenticationWindow(workspace, option, _ => true);
            Await(window.InitializeAsync());
            Assert.Equal(supported, Find<Button>(window).Any(button => button.Content as string == "認証し直す"));
            Await(window.StartAsync()); Assert.Equal(supported ? 1 : 0, posts);
            // settings-user-flow 4.9: a working login shows no 状態を更新; a harness that cannot sign in again says why instead of a button.
            Assert.DoesNotContain(Find<Button>(window), button => button.Content as string == "状態を更新");
            Assert.Equal(!supported, Find<TextBlock>(window).Any(text => text.Text == Option.StartWarning));
            window.Close();
        });
    }
    [Fact]
    public async Task TypedAuthenticationResponsesKeepBindingAndPromptForSettingsAndSetup()
    {
        const string wire = """{"schema":"aiterm.auth-ui.v1","stage":"select","binding":{"session_id":"owned","launch_id":null,"metadata_identity":"meta-1","native_id":"native-1","pane_id":"%3","server_pid":4101,"server_started":"2026-11-08T09:00:00Z","pane_pid":4102,"pane_started":"2026-11-08T09:00:01Z"},"prompt_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","choices":[{"id":"google","label":"Googleでログイン"}]}""";
        var ui = JsonSerializer.Deserialize<AuthenticationUi>(wire, BellApi.Json)!;
        Assert.Equal(ui, JsonSerializer.Deserialize<AuthenticationUi>(wire, BellApi.Json));
        using var api = new BellApi(new("http://localhost/"), new StubHandler(async (request, token) =>
        {
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
            // The server rejects a reply unless all nine binding keys come back unchanged (src/auth-ui.mjs bindingKeys).
            var sent = body.RootElement.GetProperty("binding");
            using var received = JsonDocument.Parse(wire);
            Assert.Equal(9, sent.EnumerateObject().Count());
            foreach (var key in received.RootElement.GetProperty("binding").EnumerateObject()) Assert.Equal(key.Value.GetRawText(), sent.GetProperty(key.Name).GetRawText());
            Assert.Equal(new string('a', 64), body.RootElement.GetProperty("prompt_digest").GetString());
            Assert.Equal(3, body.RootElement.EnumerateObject().Count());
            return StubHandler.Json(request.RequestUri!.AbsolutePath.StartsWith("/api/setup")
                ? """{"phase":"authenticate","harnesses":[],"complete":false,"auth":{"status":"authenticated"}}""" : Authenticated);
        }));
        await new HarnessAuthenticationApi(api).RespondAsync("codex", ui, new { kind = "choice", id = "google" });
        await new SetupApi(api).RespondAsync(ui, new { kind = "authorization_code", value = Secret });
    }
    [Theory]
    [InlineData(false)] [InlineData(true)]
    public void UnsupportedReloginAllowsTypedFirstAuthenticationAndBlocksUnknownInput(bool failInput)
    {
        Sta(() =>
        {
            var stage = "blocked"; var posts = 0;
            var ui = new AuthenticationUi { Schema = "aiterm.auth-ui.v1", Stage = "select", Title = "ログイン方法", Binding = new("owned", null, "meta-1", "native-1", "%3", 4101, "2026-11-08T09:00:00Z", 4102, "2026-11-08T09:00:01Z"), PromptDigest = new string('a', 64), Choices = [new("google", "Googleでログイン")] };
            string Current() => JsonSerializer.Serialize(new { harness = "cursor", auth = new AuthenticationState { Status = stage is "blocked" or "authenticated" ? stage : "waiting", AuthUi = stage is "select" or "paste_code" ? ui with { Stage = stage, Input = stage == "paste_code" ? "authorization_code" : null } : null } }, BellApi.Json);
            using var workspace = CreateWorkspace(async (request, token) =>
            {
                if (request.Method == HttpMethod.Post)
                {
                    posts++;
                    if (request.RequestUri!.AbsolutePath.EndsWith("/start")) stage = "select";
                    else
                    {
                        using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
                        Assert.Equal("owned", body.RootElement.GetProperty("binding").GetProperty("session_id").GetString());
                        Assert.Equal(new string('a', 64), body.RootElement.GetProperty("prompt_digest").GetString());
                        var response = body.RootElement.GetProperty("response");
                        if (response.GetProperty("kind").GetString() == "choice") { Assert.Equal("google", response.GetProperty("id").GetString()); stage = "paste_code"; }
                        else { Assert.Equal(Secret, response.GetProperty("value").GetString()); if (failInput) return StubHandler.Json(JsonSerializer.Serialize(new { message = Secret }), HttpStatusCode.BadGateway); stage = "authenticated"; }
                    }
                }
                return StubHandler.Json(Current());
            });
            var option = Option with { Id = "cursor", Name = "Cursor", ReloginSupported = false };
            var window = new HarnessAuthenticationWindow(workspace, option, _ => throw new InvalidOperationException("初回認証で資格の破棄を確認しない"));
            Await(window.InitializeAsync()); Assert.Equal(0, posts);
            Assert.Contains(Find<Button>(window), button => button.Content as string == "認証する");
            Await(window.StartAsync());
            Find<Button>(window).Single(button => System.Windows.Automation.AutomationProperties.GetName(button) == "Googleでログイン").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Pump();
            var input = Find<PasswordBox>(window).Single(); input.Password = Secret;
            var poll = typeof(HarnessAuthenticationWindow).GetMethod("PollAsync", BindingFlags.Instance | BindingFlags.NonPublic)!;
            Await((Task)poll.Invoke(window, null)!); Assert.Equal(Secret, input.Password);
            Find<Button>(window).Single(button => System.Windows.Automation.AutomationProperties.GetName(button) == "認証コードを送る").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Pump();
            Assert.Equal(3, posts); Assert.Empty(input.Password); Assert.Empty(Find<PasswordBox>(window));
            Assert.All(Find<TextBlock>(window), text => Assert.DoesNotContain(Secret, text.Text));
            if (failInput) { Await(window.InitializeAsync()); Assert.Single(Find<PasswordBox>(window)); }
            else { Assert.Equal("authenticated", window.Authentication!.Status); Assert.DoesNotContain(Find<Button>(window), button => button.Content as string is "認証する" or "認証し直す"); }
            window.Close();
        });
    }
    // OpenCode's sign-in hands back the address of a page that does not open, not a code (Apple and Linux say the same).
    [Fact]
    public void OpenCodeAsksForTheAddressAndAnUnreadTerminalCanBeReadAgain()
    {
        Sta(() =>
        {
            var reachable = true;
            const string said = "127.0.0.1 で始まるページが開けずに止まります。";
            var ui = new AuthenticationUi { Schema = "aiterm.auth-ui.v1", Stage = "paste_code", Input = "authorization_code", Message = "Open the sign-in address.", Url = "https://accounts.google.com/o/oauth2/auth", Binding = new("owned", null, "meta-1", "native-1", "%3", 4101, "2026-11-08T09:00:00Z", 4102, "2026-11-08T09:00:01Z"), PromptDigest = new string('a', 64) };
            using var workspace = CreateWorkspace((_, _) => Task.FromResult(reachable
                ? StubHandler.Json(JsonSerializer.Serialize(new { harness = "opencode", auth = new AuthenticationState { Status = "waiting", Message = said, AuthUi = ui } }, BellApi.Json))
                : StubHandler.Json("""{"error":"HARNESS_AUTH_TERMINAL_UNAVAILABLE","message":"端末につながりません。"}""", HttpStatusCode.ServiceUnavailable)));
            var option = Option with { Id = "opencode", Name = "OpenCode" };
            var window = new HarnessAuthenticationWindow(workspace, option, _ => true);
            Await(window.InitializeAsync());
            var texts = Find<TextBlock>(window).Select(text => text.Text).ToList();
            Assert.Contains(said, texts);
            Assert.DoesNotContain(ui.Message, texts);
            Assert.DoesNotContain(texts, text => text.Contains("認証コード"));
            Assert.Contains("2. そのページのアドレス全体を貼り付け", texts);
            Assert.DoesNotContain("2. 表示された認証コードを貼り付け", texts);
            Assert.Contains(Find<Button>(window), button => button.Content as string == "アドレスを送る" || System.Windows.Automation.AutomationProperties.GetName(button) == "アドレスを送る");
            window.Close();
            reachable = false;
            var unread = new HarnessAuthenticationWindow(workspace, option, _ => true, terminalId: "fox");
            Await(unread.InitializeAsync());
            Assert.Contains(Find<Button>(unread), button => System.Windows.Automation.AutomationProperties.GetAutomationId(button) == "harness-auth-refresh");
            unread.Close();
        });
    }
    [Fact]
    public void AStatusReadFailureIsShownAndTheNextReadClearsIt()
    {
        Sta(() =>
        {
            var failRead = false;
            string Waiting() => JsonSerializer.Serialize(new { harness = "codex", auth = new AuthenticationState { Status = "waiting" } }, BellApi.Json);
            using var workspace = CreateWorkspace((request, _) => Task.FromResult(failRead && request.Method == HttpMethod.Get
                ? StubHandler.Json("""{"error":"TEMPORARY"}""", HttpStatusCode.ServiceUnavailable) : StubHandler.Json(Waiting())));
            var window = new HarnessAuthenticationWindow(workspace, Option, _ => true);
            Await(window.InitializeAsync());
            var poll = typeof(HarnessAuthenticationWindow).GetMethod("PollAsync", BindingFlags.Instance | BindingFlags.NonPublic)!;
            var timer = (System.Windows.Threading.DispatcherTimer)typeof(HarnessAuthenticationWindow).GetField("timer", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(window)!;
            var status = (TextBlock)typeof(EditorWindow).GetField("Status", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(window)!;
            timer.Start();
            failRead = true; Await((Task)poll.Invoke(window, null)!);
            Assert.NotEmpty(status.Text); Assert.True(timer.IsEnabled);   // shown, and the 3-second reading goes on
            failRead = false; Await((Task)poll.Invoke(window, null)!);
            Assert.Empty(status.Text); Assert.True(timer.IsEnabled);
            window.Close();
        });
    }
    [Theory]
    [InlineData(400)] [InlineData(307)] [InlineData(0)]
    public async Task InputFailureDoesNotIncludeValueOrInnerException(int status)
    {
        using var api = new BellApi(new("http://localhost/"), new StubHandler((_, _) => status == 0 ? Task.FromException<HttpResponseMessage>(new HttpRequestException(Secret)) : Task.FromResult(StubHandler.Json(JsonSerializer.Serialize(new { message = Secret }), (HttpStatusCode)status))));
        var error = await Assert.ThrowsAsync<BellApiException>(() => new HarnessAuthenticationApi(api).InputAsync("codex", Secret, null)); Assert.DoesNotContain(Secret, error.ToString()); Assert.Null(error.InnerException);
    }
    [Fact]
    public void WarningCancellationSendsNothingAndBlockedStatusDoesNotAsk()
    {
        Sta(() =>
        {
            var posts = 0; var confirms = 0; var response = Authenticated;
            using var workspace = CreateWorkspace((request, _) => { if (request.Method == HttpMethod.Post) posts++; return Task.FromResult(StubHandler.Json(request.Method == HttpMethod.Post ? Waiting : response)); });
            var window = new HarnessAuthenticationWindow(workspace, Option, _ => { confirms++; return false; }); Await(window.InitializeAsync()); Await(window.StartAsync()); Assert.Equal(1, confirms); Assert.Equal(0, posts);
            response = """{"harness":"codex","auth":{"status":"blocked","input_required":false}}"""; Await(window.InitializeAsync()); Await(window.StartAsync()); Assert.Equal(1, confirms); Assert.Equal(1, posts); Assert.True(window.Started); Assert.Equal(IntPtr.Zero, new WindowInteropHelper(window).Handle); window.Close();
        });
    }
    [Fact]
    public void InputSurvivesUnchangedPollAndIsClearedOnFailureDeactivationAndClose()
    {
        Sta(() =>
        {
            using var workspace = CreateWorkspace((request, _) => Task.FromResult(request.RequestUri!.AbsolutePath.EndsWith("/input") ? StubHandler.Json(JsonSerializer.Serialize(new { message = Secret }), HttpStatusCode.BadRequest) : StubHandler.Json(Waiting)));
            var window = new HarnessAuthenticationWindow(workspace, Option, _ => true); Await(window.InitializeAsync()); Await(window.StartAsync());
            var input = Find<PasswordBox>(window).Single(); input.Password = Secret;
            var poll = typeof(HarnessAuthenticationWindow).GetMethod("PollAsync", BindingFlags.Instance | BindingFlags.NonPublic)!;
            Await((Task)poll.Invoke(window, null)!); Assert.Equal(Secret, input.Password); Assert.True(input.IsEnabled);
            Find<Button>(window).Single(button => button.Content as string == "入力を送る").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Pump(); Assert.Empty(input.Password);
            Assert.All(Find<TextBlock>(window), text => Assert.DoesNotContain(Secret, text.Text));
            input.Password = Secret; typeof(Window).GetMethod("OnDeactivated", BindingFlags.Instance | BindingFlags.NonPublic)!.Invoke(window, [EventArgs.Empty]); Assert.Empty(input.Password);
            input.Password = Secret; window.Close(); Assert.Empty(input.Password);
        });
    }
    [Fact]
    public void CompletedAuthenticationRemovesInputAndCancelRefreshesOfficialStatus()
    {
        Sta(() =>
        {
            var response = Waiting; var paths = new List<string>();
            using var workspace = CreateWorkspace((request, _) => { var path = request.RequestUri!.AbsolutePath; paths.Add(path); return Task.FromResult(StubHandler.Json(path.EndsWith("/cancel") ? """{"harness":"codex","auth":null}""" : response)); });
            var window = new HarnessAuthenticationWindow(workspace, Option, _ => true); Await(window.InitializeAsync()); Await(window.StartAsync());
            Find<Button>(window).Single(button => button.Content as string == "やめる").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Pump(); Assert.False(window.Started); Assert.EndsWith("/codex/cancel", paths[^2]); Assert.EndsWith("/codex", paths[^1]);
            Await(window.StartAsync()); response = Authenticated; Await(window.InitializeAsync()); Assert.False(window.Started); Assert.Empty(Find<PasswordBox>(window)); window.Close();
        });
    }
    // remote-terminal login: ?terminalId= on every call, never with a slot; only that terminal's own snapshot is accepted.
    [Fact]
    public async Task TerminalIdRidesTheQueryAndNeverSharesItWithSlot()
    {
        var seen = new List<string>();
        using var api = new BellApi(new("http://localhost/"), new StubHandler((request, _) => { seen.Add(request.Method + " " + request.RequestUri!.PathAndQuery); return Task.FromResult(StubHandler.Json("""{"harness":"codex","terminalId":"fox","reloginSupported":false,"auth":null}""")); }));
        var auth = new HarnessAuthenticationApi(api); const string fox = "fox:1";
        Assert.Equal("fox", (await auth.StatusAsync("codex", slot: "2nd", terminalId: fox)).TerminalId); await auth.StartAsync("codex", terminalId: fox); await auth.InputAsync("codex", "x", null, terminalId: fox); await auth.CancelAsync("codex", terminalId: fox);
        Assert.All(seen, line => Assert.EndsWith("?terminalId=fox%3A1", line)); Assert.Equal(4, seen.Count);
    }
    [Fact]
    public async Task TheTerminalsListRowCarriesTheStartTerms()
    {
        var seen = new List<string>();
        using var api = new BellApi(new("http://localhost/"), new StubHandler((request, _) => { seen.Add(request.RequestUri!.PathAndQuery); return Task.FromResult(StubHandler.Json("""{"harnesses":[{"id":"opencode","name":"OpenCode","members":0,"startTerms":"規約"}]}""")); }));
        var rows = await new HarnessAuthenticationApi(api).ListAsync(terminalId: "fox:1");
        Assert.Equal("/api/harness-auth?terminalId=fox%3A1", Assert.Single(seen)); Assert.Equal("規約", Assert.Single(rows.Harnesses).StartTerms);
    }
    [Fact]
    public void TerminalLoginShowsTheServerRefusalAndOnlyTheTerminalsOwnSnapshotAndCancelsOnExit()
    {
        Sta(() =>
        {
            var paths = new List<string>(); var mode = "waiting";
            using var workspace = CreateWorkspace((request, _) =>
            {
                paths.Add(request.Method + " " + request.RequestUri!.PathAndQuery);
                return Task.FromResult(mode switch
                {
                    "waiting" => StubHandler.Json("""{"harness":"codex","terminalId":"fox","reloginSupported":true,"auth":{"status":"waiting","url":"https://example.com/login","input_required":false}}"""),
                    "own" => StubHandler.Json("""{"harness":"codex","auth":{"status":"waiting","input_required":false}}"""),
                    _ => StubHandler.Json("""{"error":"HARNESS_AUTH_REMOTE_TARGET_CHANGED","message":"端末が変わりました。"}""", HttpStatusCode.Conflict),
                });
            });
            var window = new HarnessAuthenticationWindow(workspace, Option, _ => throw new InvalidOperationException("端末では警告を確認しない"), terminalId: "fox");
            Await(window.InitializeAsync()); Assert.Equal("GET /api/harness-auth/codex?terminalId=fox", paths[^1]); Assert.DoesNotContain(Find<TextBlock>(window), text => text.Text == Option.StartWarning);
            // An older server ignores ?terminalId= and answers this BellTeam's own login: refused, not shown as the terminal's.
            var status = (TextBlock)typeof(EditorWindow).GetField("Status", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(window)!;
            mode = "own"; Await(window.InitializeAsync()); Assert.NotEmpty(status.Text);
            // A refusal shows the server's sentence and forgets the started session.
            mode = "waiting"; Await(window.InitializeAsync()); Await(window.StartAsync()); Assert.True(window.Started);
            mode = "changed"; Await(window.StartAsync()); Assert.Contains("端末が変わりました。", status.Text); Assert.False(window.Started);
            mode = "waiting"; Await(window.InitializeAsync()); Await(window.StartAsync()); Assert.True(window.Started); paths.Clear();
            window.Close(); Pump(); Assert.Contains("POST /api/harness-auth/codex/cancel?terminalId=fox", paths);
        });
    }
    // Live-PTY login (usage u4/u6): the wire shape of the terminal snapshot and the two input bodies of POST .../input.
    [Fact]
    public void LiveTerminalSnapshotAndInputBodiesMatchTheContract()
    {
        var snapshot = JsonSerializer.Deserialize<HarnessAuthenticationResponse>("""{"harness":"codex","removable":true,"startWarning":null,"auth":{"status":"waiting","session_id":"s1","terminal":{"screen":"Pick one","cols":120,"rows":40,"seq":3,"alive":true,"redacted":true}}}""", BellApi.Json)!;
        Assert.True(snapshot.Removable); Assert.Null(snapshot.StartWarning); Assert.Equal("s1", snapshot.Auth!.SessionId); Assert.Equal(new AuthenticationTerminal("Pick one", 120, 40, 3, true, true), snapshot.Auth.Terminal); Assert.True(snapshot.Auth.CanType);
        Assert.False(snapshot.Auth with { SessionId = null } is { CanType: true }); Assert.False(snapshot.Auth with { Terminal = snapshot.Auth.Terminal! with { Alive = false } } is { CanType: true });
        Assert.Equal("""{"session_id":"s1","text":"abc","submit":true}""", JsonSerializer.Serialize(AuthenticationInput.Body("abc", null, "s1", true), BellApi.Json));
        Assert.Equal("Ctrl+C", JsonDocument.Parse(JsonSerializer.Serialize(AuthenticationInput.Body(null, "Ctrl+C", "s1"), BellApi.Json)).RootElement.GetProperty("key").GetString());
        Assert.Equal("""{"key":"Enter"}""", JsonSerializer.Serialize(AuthenticationInput.Body(null, "Enter"), BellApi.Json));
        Assert.Equal(10, AuthenticationTerminal.Keys.Length);
        Assert.False(JsonSerializer.Deserialize<HarnessAuthenticationsResponse>("""{"harnesses":[{"id":"claude","name":"Claude","members":1,"startWarning":null,"removable":false}]}""", BellApi.Json)!.Harnesses[0].Removable ?? true);
    }
    [Fact]
    public void LiveTerminalShowsTheScreenAndSendsSessionBoundInputInPlace()
    {
        Sta(() =>
        {
            var screen = "Pick one\n> 1. Login"; var seq = 3; var sent = new List<string>();
            string Snapshot() => JsonSerializer.Serialize(new { harness = "codex", removable = true, startWarning = (string?)null, auth = new { status = "waiting", session_id = "s1", url = "https://example.com/login", terminal = new { screen, cols = 120, rows = 40, seq, alive = true, redacted = false } } });
            using var workspace = CreateWorkspace(async (request, token) =>
            {
                if (request.Method == HttpMethod.Post) { Assert.EndsWith("/codex/input", request.RequestUri!.AbsolutePath); sent.Add(await request.Content!.ReadAsStringAsync(token)); screen = "Next screen"; seq++; }
                return StubHandler.Json(Snapshot());
            });
            var window = new HarnessAuthenticationWindow(workspace, Option, _ => true); Await(window.InitializeAsync());
            string Id(DependencyObject item) => System.Windows.Automation.AutomationProperties.GetAutomationId(item);
            var terminal = Find<TextBox>(window).Single(box => Id(box) == "harness-auth-terminal"); Assert.Equal("Pick one\n> 1. Login", terminal.Text);
            Assert.Equal(AuthenticationTerminal.Keys, Find<Button>(window).Where(button => Id(button).StartsWith("harness-auth-key-")).Select(button => (string)button.Content));
            // The URL stays a hint above the terminal; the legacy raw input is not drawn next to it.
            Assert.Contains(Find<Button>(window), button => Id(button) == "harness-auth-link"); Assert.Empty(Find<PasswordBox>(window));
            void WaitFor(Func<bool> done) { var until = DateTime.UtcNow.AddSeconds(5); while (!done()) { if (DateTime.UtcNow > until) throw new TimeoutException(); Pump(); Thread.Sleep(1); } }
            Find<Button>(window).Single(button => Id(button) == "harness-auth-key-Down").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); WaitFor(() => sent.Count == 1);
            Assert.Equal("""{"session_id":"s1","key":"Down"}""", sent[0]); WaitFor(() => terminal.Text == "Next screen");
            var field = Find<TextBox>(window).Single(box => Id(box) == "harness-auth-terminal-input"); field.Text = "hello";
            Find<Button>(window).Single(button => Id(button) == "harness-auth-terminal-send").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); WaitFor(() => sent.Count == 2);
            Assert.Equal("""{"session_id":"s1","text":"hello","submit":true}""", sent[1]); WaitFor(() => field.Text.Length == 0);
            // Redraws replace the text in place: the same box, never a new one.
            Assert.Same(terminal, Find<TextBox>(window).Single(box => Id(box) == "harness-auth-terminal")); window.Close();
        });
    }
    [Theory]
    [InlineData("codex", true, true)] [InlineData("codex", false, false)] [InlineData("codex", null, false)] [InlineData("claude", true, false)]
    public void RemoveButtonFollowsTheSnapshotsRemovable(string id, bool? removable, bool shown)
    {
        Sta(() =>
        {
            using var workspace = CreateWorkspace((_, _) => Task.FromResult(StubHandler.Json(JsonSerializer.Serialize(new { harness = id, removable, auth = new { status = "authenticated" } }))));
            var window = new HarnessAuthenticationWindow(workspace, Option with { Id = id }, _ => true); Await(window.InitializeAsync());
            Assert.Equal(shown, Find<Button>(window).Any(button => System.Windows.Automation.AutomationProperties.GetAutomationId(button) == "harness-auth-remove")); window.Close();
        });
    }
    // opencode-seat.md "Google's data terms come first": shown before every start, even when nobody is signed in; agreeing sends terms_shown.
    [Theory]
    [InlineData(true)] [InlineData(false)]
    public void DataTermsAreShownBeforeAStartAndOnlyAnAgreedStartSaysSo(bool agreed)
    {
        Sta(() =>
        {
            var shown = new List<string>(); var bodies = new List<string>();
            using var workspace = CreateWorkspace(async (request, token) =>
            {
                if (request.Method == HttpMethod.Post) bodies.Add(await request.Content!.ReadAsStringAsync(token));
                return StubHandler.Json("""{"harness":"opencode","startTerms":"約束の文","auth":{"status":"blocked","input_required":false}}""");
            });
            var window = new HarnessAuthenticationWindow(workspace, new("opencode", "OpenCode", 0, null), text => { shown.Add(text); return agreed; });
            Await(window.InitializeAsync()); Await(window.StartAsync());
            Assert.Equal(["約束の文"], shown);
            Assert.Equal(agreed ? ["{\"terms_shown\":true}"] : [], bodies);
            window.Close();
        });
    }
    private static Workspace CreateWorkspace(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> authentication)
    {
        var workspace = new Workspace(origin => new BellApi(origin, new StubHandler((request, token) => request.RequestUri!.AbsolutePath.StartsWith("/api/harness-auth") ? authentication(request, token) : Task.FromResult(StubHandler.Json(request.RequestUri.AbsolutePath switch { "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => ApiTests.Bots, "/api/rooms" => ApiTests.Rooms, "/api/queue" => """{"items":[]}""", "/api/owner" => """{"owner":{"name":"利用者"}}""", _ => ApiTests.Page })))));
        Await(workspace.ConnectAsync("http://localhost", listen: false)); return workspace;
    }
    private static IEnumerable<T> Find<T>(DependencyObject root) where T : DependencyObject { if (root is T match) yield return match; foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()) foreach (var item in Find<T>(child)) yield return item; }
    private static void Pump() { var frame = new DispatcherFrame(); Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => frame.Continue = false)); Dispatcher.PushFrame(frame); }
    private static void Await(Task task) { var until = DateTime.UtcNow.AddSeconds(5); while (!task.IsCompleted) { if (DateTime.UtcNow > until) throw new TimeoutException(); Pump(); Thread.Sleep(1); } task.GetAwaiter().GetResult(); }
    private static void Sta(Action action) { Exception? failure = null; var thread = new Thread(() => { try { SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher)); action(); } catch (Exception error) { failure = error; } finally { Dispatcher.CurrentDispatcher.InvokeShutdown(); } }); thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join(); if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw(); }
}
