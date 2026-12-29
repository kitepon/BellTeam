using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// a485, C-04 (app-sessions.md sections 2 and 4): the console code, the Bearer header, the DPAPI token file, the code screen. Cases follow the Linux AppLoginTests.
[Collection("AccountState")]
public sealed class AppLoginTests
{
    private sealed class Server(params string[] polls) : HttpMessageHandler
    {
        public readonly List<string> Calls = []; public string? Authorization, ConsoleBody; public int PollCount; public int FailPolls;
        public string Sessions = """{"sessions":[{"id":"S1","kind":"windows","origin":"phone","networkClass":"lan","createdAt":"2026-11-20T10:00:00.000Z","lastUsedAt":"2026-11-21T10:00:00.000Z","current":true},{"id":"S2","kind":"web","origin":"added","networkClass":"unknown","createdAt":"2026-11-21T09:00:00.000Z","issuedBy":"S1","current":false}]}""";
        private static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) => new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath; Calls.Add(request.Method + " " + path);
            Authorization = request.Headers.Authorization?.ToString();
            if (path == "/api/login/start") return Json("""{"loginId":"L1","status":"waiting_second_hand","expiresAt":"2999-01-01T00:00:00.000Z","pollAfterMs":3000}""");
            if (path == "/api/login/L1/cancel") return Json("""{"loginId":"L1","status":"cancelled"}""");
            if (path == "/api/login/console") { ConsoleBody = await request.Content!.ReadAsStringAsync(token); return ConsoleBody.Contains("GOOD") ? Json("""{"status":"approved","sessionId":"S1","token":"tok-console"}""") : Json("""{"error":"LOGIN_CODE_INVALID"}""", HttpStatusCode.Forbidden); }
            if (path == "/api/home/sessions/S1") return Json("""{"ok":true}""");
            if (path == "/api/sessions") return Json(Sessions);
            if (path == "/api/sessions/S2") { Sessions = """{"sessions":[]}"""; return Json("""{"id":"S2","status":"ended"}"""); }
            if (path == "/api/login/L1")
            {
                if (FailPolls-- > 0) return Json("""{"error":"LOGIN_RATE_LIMITED"}""", (HttpStatusCode)429);
                return Json(polls[Math.Min(PollCount++, polls.Length - 1)]);
            }
            return new HttpResponseMessage(HttpStatusCode.NotFound);
        }
    }
    private sealed class Probe(string session, HttpStatusCode status = HttpStatusCode.OK) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
            => Task.FromResult(new HttpResponseMessage(request.RequestUri!.AbsolutePath == "/api/session" ? status : HttpStatusCode.NotFound) { Content = new StringContent(session, Encoding.UTF8, "application/json") });
    }

    private sealed class Home(string homeSession, string session, HttpStatusCode homeStatus = HttpStatusCode.OK, HttpStatusCode sessionStatus = HttpStatusCode.OK) : HttpMessageHandler
    {
        public string? Authorization;
        private static HttpResponseMessage Json(string body, HttpStatusCode status) => new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath; Authorization = request.Headers.Authorization?.ToString();
            return Task.FromResult(path switch
            {
                "/api/home/session" => homeStatus == HttpStatusCode.NotFound ? new HttpResponseMessage(HttpStatusCode.NotFound) : homeStatus is HttpStatusCode.Redirect or HttpStatusCode.Forbidden ? new HttpResponseMessage(homeStatus) : Json(homeSession, homeStatus),
                "/api/session" => Json(session, sessionStatus),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound),
            });
        }
    }
    private const string HomeBound = """{"capability":"login-billing-home/1","bound":true,"enforced":true}""", HomeUnbound = """{"capability":"login-billing-home/1","bound":false,"enforced":false}""";

    [Fact]
    public async Task AHomeServerRoutesToTheCodeLoginAnOldOneKeepsAccessAnUnboundOneAsksForTheFirstCodeAndAnUnjudgeableOneKeepsTheToken()
    {
        using var enforced = new Workspace(origin => new BellApi(origin, new Home(HomeBound, """{"authenticated":false,"authMode":"local"}""")));
        await enforced.ConnectAsync("http://localhost:1/", listen: false);
        Assert.True(enforced.NeedsLogin); Assert.True(enforced.SessionLoginRequired);
        using var old = new Workspace(origin => new BellApi(origin, new Home("", """{"authenticated":false,"authMode":"cloudflare"}""", HttpStatusCode.NotFound)));
        await old.ConnectAsync("http://localhost:1/", listen: false);
        Assert.True(old.NeedsLogin); Assert.False(old.SessionLoginRequired);
        // Legacy behind Access: the optional home probe is refused (302/401/non-JSON 403) while the ordinary session answers: connected, no login screen. A refused ordinary session still asks for login.
        foreach (var refusal in new[] { HttpStatusCode.NotFound, HttpStatusCode.Redirect, HttpStatusCode.Unauthorized, HttpStatusCode.Forbidden })
        {
            using var legacy = new Workspace(origin => new BellApi(origin, new Home("", """{"authenticated":true,"authMode":"cloudflare"}""", refusal)));
            await legacy.ConnectAsync("http://localhost:1/", listen: false);
            Assert.False(legacy.NeedsLogin); Assert.False(legacy.SessionLoginRequired);
        }
        using var refused = new Workspace(origin => new BellApi(origin, new Home("", "", HttpStatusCode.NotFound, HttpStatusCode.Unauthorized)));
        await refused.ConnectAsync("http://localhost:1/", listen: false);
        Assert.True(refused.NeedsLogin);
        using var unbound = new Workspace(origin => new BellApi(origin, new Home(HomeUnbound, """{"authenticated":true,"authMode":"local"}""")));
        await unbound.ConnectAsync("http://localhost:1/", listen: false);
        Assert.True(unbound.NeedsLogin); Assert.False(unbound.ConnectionRetryable);   // no owner yet and no token: the first console code binds one
        using var held = new Workspace(origin => new BellApi(origin, new Home(HomeUnbound, """{"authenticated":true,"authMode":"local"}""")) { SessionToken = "tok" });
        await held.ConnectAsync("http://localhost:1/", listen: false);
        Assert.False(held.NeedsLogin);
        using var busy = new Workspace(origin => new BellApi(origin, new Home("""{"error":"SESSION_STORE_UNAVAILABLE"}""", "{}", HttpStatusCode.ServiceUnavailable)) { SessionToken = "tok" });
        await busy.ConnectAsync("http://localhost:1/", listen: false);
        Assert.False(busy.NeedsLogin); Assert.True(busy.ConnectionRetryable); Assert.Equal("サーバーの準備中です。", busy.ConnectionError); Assert.Equal("tok", busy.Management.Api.SessionToken);
    }

    private sealed class Console : HttpMessageHandler
    {
        public string? Body;
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Body = await request.Content!.ReadAsStringAsync(token);
            var (body, status) = Body.Contains("GOOD") ? ("""{"token":"tok-console","sessionId":"S1"}""", HttpStatusCode.OK) : Body.Contains("NONE") ? ("{}", HttpStatusCode.OK) : ("""{"error":"LOGIN_CODE_INVALID"}""", HttpStatusCode.Forbidden);
            return new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }
    }

    [Fact]
    public async Task TheConsoleCodeGivesTheTokenOnceAndEveryRefusalHasItsSentence()
    {
        var server = new Console(); var api = new HomeLoginApi(new BellApi(new("http://localhost/"), server));
        var answer = await api.ConsoleAsync("  GOOD-0000-00000 ");
        Assert.Equal(("tok-console", "S1", """{"code":"GOOD-0000-00000"}"""), (answer.Token, answer.SessionId, server.Body));   // trimmed, one POST
        Assert.Equal(HomeLoginText.CodeInvalid, HomeLoginText.Of(await Assert.ThrowsAsync<BellApiException>(() => api.ConsoleAsync("BAD"))));
        Assert.Equal(HomeLoginText.NoResult, (await Assert.ThrowsAsync<BellApiException>(() => api.ConsoleAsync("NONE"))).Message);   // an answer without a token is a failure, not a login
        Assert.Equal(SignInText.AddressNotRegistered, HomeLoginText.Of(new BellApiException("x", HttpStatusCode.Forbidden, "AUDIENCE_UNKNOWN")));
        Assert.Equal("BellTeamがログインを受け付けませんでした（500）。", HomeLoginText.Of(new BellApiException("x", HttpStatusCode.InternalServerError, "OTHER")));
    }

    [Fact]
    public void TheTokenIsKeptPerServerAndForgottenOnRequest()
    {
        var directory = Directory.CreateTempSubdirectory("bellteam-tokens-").FullName; var store = new DpapiSessionTokenStore(directory);
        Uri a = new("https://a.example/"), b = new("https://b.example/");
        Assert.Null(store.Load(a));
        store.Save(a, "ta"); store.Save(b, "tb");
        Assert.Equal(("ta", "tb"), (new DpapiSessionTokenStore(directory).Load(a), store.Load(b)));
        Assert.DoesNotContain("ta", File.ReadAllText(Directory.GetFiles(directory)[0], System.Text.Encoding.Latin1));   // protected, not plain
        store.Clear(a); Assert.Null(store.Load(a)); Assert.Equal("tb", store.Load(b));
        File.WriteAllBytes(Directory.GetFiles(directory)[0], [1, 2, 3]); Assert.Null(store.Load(b));   // a file this user cannot unprotect asks for a new code
        store.DeleteAll(); store.DeleteAll(); Assert.False(Directory.Exists(directory));
        store.Clear(a);   // no token and no folder: forgetting is not an error (0.9.36 died here at start-up on a home server asking for a login)
    }

    [Fact]
    public void TheCodeScreenSubmitsOnceShowsTheRefusalAndIgnoresABlankCode() => RunSta(() =>
    {
        var seen = new List<string>(); var answer = (string?)"コードが違うか、すでに使われています。";
        var view = new ServerCodeView(code => { seen.Add(code); return Task.FromResult(answer); }, () => { });
        view.SubmitAsync().GetAwaiter().GetResult(); Assert.Empty(seen);   // blank: nothing is sent
        view.Code = "GOOD-0000-00000"; view.SubmitAsync().GetAwaiter().GetResult();
        Assert.Equal(["GOOD-0000-00000"], seen); Assert.Equal(answer, view.ErrorText);
        answer = null; view.SubmitAsync().GetAwaiter().GetResult();
        Assert.Equal(2, seen.Count); Assert.Null(view.ErrorText);
        Assert.Contains(AppStrings.StartupViews_ServerCodeView_2, Texts(view));
    });

    [Fact]
    public async Task TheSessionTokenIsABearerHeaderAndSignOutDeletesTheSession()
    {
        var server = new Server("{}"); using var api = new BellApi(new("http://localhost/"), server) { SessionToken = "abc" };
        await api.GetAsync<System.Text.Json.JsonElement>("/api/login/L1");
        Assert.Equal("Bearer abc", server.Authorization);
        await new PlanningApi(api).EndHomeSessionAsync("S1");
        Assert.Equal("DELETE /api/home/sessions/S1", server.Calls.Last());
    }

    private static Kitepon.LoginBilling.Desktop.DesktopLocal Local() => AccountStore.Create(new Kitepon.LoginBilling.Desktop.MemoryPassStore());   // the same wiring as the app's (the Apple-return line included)

    // Mint 2026-11-23: makeRequest("google") signs in by itself (it opens Google's page, then listens). Rapi's table: the card offers 「QRを出す（Apple）」 and 「QRを出す（Google）」 and nothing opens before one is pressed.
    // The first-screen-parent-approval row (the Owner 2026-11-24): a device that is not approved sees the process at once: the app's name, the purpose, the Owner's first-sign-in text and the two sign-in buttons (Apple first); Contract 1.46:
    // both sign in on this PC in the browser first (the browser step has やめる), then the QR. Nothing opens before a button is pressed, and Apple's sign-in is asked once.
    [Fact]
    public void TheFirstScreenShowsTheProcessAndBothSignInsOpenTheBrowserOnce() => RunSta(() =>
    {
        var opened = new List<Uri>(); var before = AccountStore.OpenBrowser; AccountStore.OpenBrowser = uri => { opened.Add(uri); return Task.CompletedTask; };
        try
        {
            var gate = new AccountGateView(Local(), () => { });
            Until(() => Texts(gate).Contains(LocalFormText.FirstSignInChildOnly)); Assert.Empty(opened);   // nothing opens before the person presses a button
            Assert.Equal(["BellTeam", "AIのチームに、スマホやPCから指示できます。"], Texts(gate).Where(text => text.Length > 1).Take(2));
            var icon = Assert.Single(Descendants<Image>(gate)); Assert.Equal(88, icon.Width); Assert.True(icon.Source.Width > 0);   // the BellTeam app icon (the same image as Apple's), not a glyph   // the name, one line of purpose, then the Owner's text
            Assert.Equal([SignInText.Apple, SignInText.Google, AppStrings.FirstScreen_ContinueFree], Descendants<Button>(gate).Select(b => System.Windows.Automation.AutomationProperties.GetName(b)));   // Apple first, shown once
            Assert.DoesNotContain(Texts(gate), text => text == LocalFormText.CardTitle || text == LocalFormText.StatusUnpaid);   // no billing card on the first screen (the Owner's lead itself says 購読済み)
            Render(gate, "01-initial-child-screen");
            Click(gate, SignInText.Apple); Until(() => opened.Count == 1);
            var query = System.Web.HttpUtility.ParseQueryString(opened[0].Query);   // Apple's own page, BellTeam's Services ID, the library's return page, the fragment way
            Assert.Equal(("appleid.apple.com", "dev.kitepon.bellbot.signin", "https://login-billing.kitepon.dev/apple-return", "code id_token", "fragment"), (opened[0].Host, query["client_id"], query["redirect_uri"], query["response_type"], query["response_mode"]));
            Assert.Matches(@"^[A-Za-z0-9_-]+\.\d+$", query["state"]!); Assert.False(string.IsNullOrEmpty(query["nonce"]));   // state = the loopback's path token and its port
            Assert.Contains(SignInText.Waiting, Texts(gate)); Assert.Empty(Descendants<QrView>(gate));
            Assert.Single(Descendants<Spinner>(gate));   // contract 1.73: a spinner while the sign-in runs
            Render(gate, "02-signing-in-spinner");
            Assert.Equal([SignInText.Cancel, AppStrings.FirstScreen_ContinueFree], Descendants<Button>(gate).Select(b => System.Windows.Automation.AutomationProperties.GetName(b)));   // the browser step has its one way out
            Click(gate, SignInText.Cancel); Until(() => Descendants<Button>(gate).Any(b => System.Windows.Automation.AutomationProperties.GetName(b) == SignInText.Google));
            Click(gate, SignInText.Google); Until(() => opened.Count == 2);
            Assert.Contains(SignInText.Waiting, Texts(gate)); Assert.False(gate.Account.Entitled);
            Assert.DoesNotContain(Descendants<Button>(gate), b => b.Visibility == Visibility.Visible && System.Windows.Automation.AutomationProperties.GetName(b) == StoreAccountText.GateNext);
            Click(gate, SignInText.Cancel); Until(() => Descendants<Button>(gate).Any(b => System.Windows.Automation.AutomationProperties.GetName(b) == SignInText.Apple));
            gate.Dispose();
        }
        finally { AccountStore.OpenBrowser = before; }
    });

    // Contract 1.73 (screen-placement.md "Showing state and errors"): a failed try says so right under the two sign-in buttons, inside the card.
    [Fact]
    public void AFailedTryShowsItsErrorRightUnderTheSignInButtons() => RunSta(() =>
    {
        var before = AccountStore.OpenBrowser; AccountStore.OpenBrowser = _ => throw new Kitepon.LoginBilling.Desktop.LoginBillingException("signin_failed", 0, "x");
        try
        {
            var gate = new AccountGateView(Local(), () => { });
            Until(() => Descendants<Button>(gate).Any(b => System.Windows.Automation.AutomationProperties.GetName(b) == SignInText.Google));
            Click(gate, SignInText.Google);
            Until(() => Descendants<TextBlock>(gate).Any(t => System.Windows.Automation.AutomationProperties.GetAutomationId(t) == "first-screen-error"));
            var card = (Panel)((FrameworkElement)Descendants<TextBlock>(gate).First(t => System.Windows.Automation.AutomationProperties.GetAutomationId(t) == "first-screen-error")).Parent;
            var google = Descendants<Button>(gate).First(b => System.Windows.Automation.AutomationProperties.GetName(b) == SignInText.Google);
            Assert.Equal(card.Children.IndexOf(google) + 1, card.Children.Count - 1);   // the error is the element right after the Google button
            Render(gate, "03-error-under-buttons");
            gate.Dispose();
        }
        finally { AccountStore.OpenBrowser = before; }
    });

    // After sign-in on a device that is not approved: 「使っている端末の承認を待っています」, the QR, its validity, the Owner's QR text, やめる (a request on screen is what the library hands back after a sign-in).
    [Fact]
    public void AfterSignInTheScreenWaitsForTheParentWithTheQrItsValidityAndTheOwnersText() => RunSta(() =>
    {
        var expiry = DateTimeOffset.Now.AddMinutes(10); var link = "https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbq4:" + new string('A', 170);
        var view = new FirstScreenView(new AccountView(Local())); view.ShowApproval(link, expiry);
        var texts = Texts(view);
        Assert.Equal("使っている端末の承認を待っています", texts[0]); Assert.Single(Descendants<QrView>(view));
        Assert.Contains(LocalFormText.ValidUntil(expiry), texts); Assert.Contains("親となる端末（課金操作をするカメラのあるスマートフォンがお勧め）のカメラでQRコードを読んでください。", texts);
        Assert.Equal([LocalFormText.Cancel], Descendants<Button>(view).Select(b => System.Windows.Automation.AutomationProperties.GetName(b)));
        Assert.DoesNotContain(texts, text => text.Contains("親にする", StringComparison.Ordinal));   // BellTeam has no keyholes: no start choice
    });

        // Contract 1.73 / Cecil F7: the waiting QR screen carries the return-link paste (field, button, spinner while checked, the refusal under the button) so a first-time PC is never dead-ended when the LAN reply cannot reach it.
    // BT_RENDER_DIR set: the same states are also drawn to PNG (RenderTargetBitmap, the L4 renders of the audit).
    [Fact]
    public void TheWaitingQrScreenHasTheReturnLinkPasteWithSpinnerAndErrorUnderTheButton() => RunSta(() =>
    {
        var done = new TaskCompletionSource<string?>(); var seen = new List<string>();
        var view = new FirstScreenView(new AccountView(Local())); view.ShowApproval("QR-LINK", DateTimeOffset.Now.AddMinutes(10), "QR-CODE", text => { seen.Add(text); return done.Task; });
        string Id(DependencyObject o) => System.Windows.Automation.AutomationProperties.GetAutomationId(o);
        var go = Descendants<Button>(view).Single(b => Id(b) == "first-screen-paste-go"); var box = Descendants<TextBox>(view).Single(b => Id(b) != "first-screen-code");
        var busy = Descendants<Spinner>(view).Single(s => Id(s) == "first-screen-paste-busy"); var error = Descendants<TextBlock>(view).Single(t => Id(t) == "first-screen-paste-error");
        Assert.Equal(Visibility.Collapsed, busy.Visibility); Assert.Equal(Visibility.Collapsed, error.Visibility);
        Render(view, "04a-waiting-qr");
        box.Text = "lbr1:abc"; go.RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
        Assert.Equal(["lbr1:abc"], seen); Assert.Equal(Visibility.Visible, busy.Visibility); Render(view, "04b-waiting-qr-paste-spinner");
        done.SetResult("QRを読み取れませんでした。"); Until(() => busy.Visibility == Visibility.Collapsed);
        Assert.Equal(Visibility.Visible, error.Visibility); Assert.Equal("QRを読み取れませんでした。", error.Text);
        var panel = (Panel)error.Parent; Assert.Equal(panel.Children.IndexOf(go) + 2, panel.Children.IndexOf(error));   // go, spinner, then the refusal
        Render(view, "04c-waiting-qr-paste-error");
    });

    // Marian L1: the paste hint is drawn once (the field's own placeholder), the field has a visible border, and the join code stays inside a 640 px window under the QR (no scrolling).
    [Fact]
    public void TheWaitingQrScreenShowsThePasteHintOnceInABorderedFieldAndTheCodeWithoutScrolling() => RunSta(() =>
    {
        var view = new FirstScreenView(new AccountView(Local())); view.ShowApproval("QR-LINK", DateTimeOffset.Now.AddMinutes(10), "QR-CODE", text => Task.FromResult<string?>(null));
        view.Measure(new Size(520, double.PositiveInfinity)); view.Arrange(new Rect(0, 0, 520, view.DesiredSize.Height)); view.UpdateLayout();
        Assert.Single(Texts(view), text => text == AppStrings.Audit_PasteHint);
        var box = Descendants<TextBox>(view).Single(b => System.Windows.Automation.AutomationProperties.GetAutomationId(b) != "first-screen-code");
        var border = Assert.IsType<Border>(((FrameworkElement)box.Parent).Parent); Assert.True(border.BorderThickness.Left > 0 && border.BorderBrush is not null);
        var code = Descendants<TextBox>(view).Single(b => System.Windows.Automation.AutomationProperties.GetAutomationId(b) == "first-screen-code");
        Assert.True(code.TransformToAncestor(view).Transform(new Point(0, code.ActualHeight)).Y <= 560, "the join code is below the 640 px window's fold");
    });

    // L4: the paid device's gate (サーバーにつなぐ) drawn to PNG; no assertion beyond the button being shown.
    [Fact]
    public void TheGateOfAPaidDeviceShowsTheConnectButton() => RunSta(() =>
    {
        var gate = new AccountGateView(Local(), () => { });
        var type = typeof(AccountView); type.GetProperty("Paid")!.SetValue(gate.Account, new Kitepon.LoginBilling.Desktop.LocalPaid("p", DateTimeOffset.Now.AddDays(30), "s"));
        type.GetMethod("Render", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.DeclaredOnly, Type.EmptyTypes)!.Invoke(gate.Account, null);
        Assert.Contains(Descendants<Button>(gate), b => b.Visibility == Visibility.Visible && System.Windows.Automation.AutomationProperties.GetName(b) == StoreAccountText.GateNext);
        Render(gate, "05-post-approval-connect"); gate.Dispose();
    });

    // Stage-1 F4: a sign-in kept on an unpaid PC (idle, expired or revoked) keeps サインアウト and アカウントを削除 on the first screen.
    [Theory]
    [InlineData(null, false)]
    [InlineData("""{"provider":"apple","sub":"s1"}""", true)]
    public void TheIdleFirstScreenOffersSignOutAndDeletionOnlyWithAKeptSignIn(string? record, bool shown) => RunSta(() =>
    {
        var store = new Kitepon.LoginBilling.Desktop.MemoryPassStore();
        if (record is not null) store.Write(new Kitepon.LoginBilling.Desktop.StoredPass(record, "local"));
        var view = new FirstScreenView(new AccountView(AccountStore.Create(store), () => { }));
        var ids = Descendants<Button>(view).Select(System.Windows.Automation.AutomationProperties.GetAutomationId).ToArray();
        Assert.Equal(shown, ids.Contains("first-screen-signout")); Assert.Equal(shown, ids.Contains("first-screen-delete"));
    });

    // Stage-1 F6(2): the real join code is about 1,600 characters; the box shows two whole lines (the rest scrolls), neither cut nor as tall as the code.
    [Fact]
    public void ALongJoinCodeShowsTwoWholeLines() => RunSta(() =>
    {
        var view = new FirstScreenView(new AccountView(Local())); view.ShowApproval("QR-LINK", DateTimeOffset.Now.AddMinutes(10), "#lbc1:" + new string('A', 1600));
        view.Measure(new Size(520, double.PositiveInfinity)); view.Arrange(new Rect(0, 0, 520, view.DesiredSize.Height)); view.UpdateLayout();
        var code = Descendants<TextBox>(view).Single(b => System.Windows.Automation.AutomationProperties.GetAutomationId(b) == "first-screen-code");
        Assert.Equal(1, code.GetLastVisibleLineIndex());
        var second = code.GetRectFromCharacterIndex(code.GetCharacterIndexFromLineIndex(1));
        Assert.True(second.Bottom <= code.ActualHeight && code.ActualHeight < 80, $"line 2 bottom {second.Bottom}, box {code.ActualHeight}");
    });

    // L4 render helper: cold-start child screens to PNG when BT_RENDER_DIR is set, else nothing.
    private static void Render(FrameworkElement view, string name)
    {
        var dir = Environment.GetEnvironmentVariable("BT_RENDER_DIR"); if (string.IsNullOrEmpty(dir)) return;
        Directory.CreateDirectory(dir); var host = new Border { Background = System.Windows.Media.Brushes.White, Child = view };
        host.Measure(new Size(720, 1400)); host.Arrange(new Rect(0, 0, 720, host.DesiredSize.Height)); host.UpdateLayout();
        var bitmap = new System.Windows.Media.Imaging.RenderTargetBitmap(720, (int)Math.Ceiling(host.DesiredSize.Height), 96, 96, System.Windows.Media.PixelFormats.Pbgra32); bitmap.Render(host);
        var encoder = new System.Windows.Media.Imaging.PngBitmapEncoder(); encoder.Frames.Add(System.Windows.Media.Imaging.BitmapFrame.Create(bitmap));
        using var stream = File.Create(Path.Combine(dir, name + ".png")); encoder.Save(stream); host.Child = null;
    }

// Contract 1.70 s11.12: the QR's text code stands beside it: selectable, with a copy button.
    [Fact]
    public void TheFirstScreenShowsTheQrTextCodeBesideTheQr() => RunSta(() =>
    {
        var view = new FirstScreenView(new AccountView(Local())); view.ShowApproval("QR-LINK", DateTimeOffset.Now.AddMinutes(10), "QR-CODE");
        var box = Descendants<TextBox>(view).Single(b => System.Windows.Automation.AutomationProperties.GetAutomationId(b) == "first-screen-code");
        Assert.Equal("QR-CODE", box.Text); Assert.True(box.IsReadOnly);
        Assert.Contains(LocalFormText.CodeHint, Texts(view)); Assert.DoesNotContain(ChildJoinText.CodeLead, Texts(view));   // BellTeam's own code is pasted into the parent device, not Approval Box
        Assert.Contains(Descendants<Button>(view), b => System.Windows.Automation.AutomationProperties.GetAutomationId(b) == "first-screen-code-copy");
    });

    // login-billing 1.60: a keyed request has no plain code; the button asks for it, a cancel leaves the QR waiting, the code stays through a repaint of the same QR, a failure gets its line.
    [Fact]
    public void ABoundCodeIsAskedForByTheButtonAndKeptForTheSameQr() => RunSta(() =>
    {
        var done = new TaskCompletionSource<string>(); var asked = 0;
        Task<string> Bound(CancellationToken ct) { asked++; return done.Task.WaitAsync(ct); }
        var view = new FirstScreenView(new AccountView(Local())); view.ShowApproval("BOUND-QR", DateTimeOffset.Now.AddMinutes(10), null, null, Bound);
        Assert.DoesNotContain(Descendants<TextBox>(view), b => System.Windows.Automation.AutomationProperties.GetAutomationId(b) == "first-screen-code");
        Click(view, ChildJoinText.CodeLabel); Assert.Equal(1, asked);
        done.SetResult("BOUND-CODE"); Until(() => Descendants<TextBox>(view).Any(b => b.Text == "BOUND-CODE"));
        Assert.Contains(LocalFormText.CodeHint, Texts(view));
        Assert.DoesNotContain(Descendants<Button>(view), b => System.Windows.Automation.AutomationProperties.GetName(b) == ChildJoinText.CodeLabel);
        var again = new FirstScreenView(new AccountView(Local())); again.ShowApproval("BOUND-QR", DateTimeOffset.Now.AddMinutes(10), null, null, Bound);
        Assert.Contains(Descendants<TextBox>(again), b => b.Text == "BOUND-CODE");   // the same QR repainted keeps the code without asking again
        Assert.Equal(1, asked);
        var other = new FirstScreenView(new AccountView(Local())); other.ShowApproval("OTHER-QR", DateTimeOffset.Now.AddMinutes(10), null, null, _ => Task.FromException<string>(new InvalidOperationException("x")));
        Click(other, ChildJoinText.CodeLabel); Until(() => Texts(other).Contains(ChildJoinText.FailedLine(null)));
        Assert.Contains(Descendants<Button>(other), b => System.Windows.Automation.AutomationProperties.GetName(b) == ChildJoinText.CodeLabel);   // the QR stays and the person may try again
    });

    // Contract 1.46: Apple's page returns to the library's page, which posts to this PC's loopback with the state; Apple's own error code is shown at that moment only, and the person's own cancel says nothing.
    [Theory]
    [InlineData("access_denied", true)]
    [InlineData("user_cancelled_authorize", false)]
    public void AnAppleErrorReturnedToTheLoopbackShowsItsCodeAndACancelShowsNothing(string error, bool shown) => RunSta(() =>
    {
        var opened = new List<Uri>(); var before = AccountStore.OpenBrowser; AccountStore.OpenBrowser = uri => { opened.Add(uri); return Task.CompletedTask; };
        var logBefore = AccountStore.AppleReturnLogPath; var logFile = Path.Combine(Path.GetTempPath(), "bt-apple-return-" + Guid.NewGuid().ToString("N"), "apple-return.log"); AccountStore.AppleReturnLogPath = logFile;
        try
        {
            var gate = new AccountGateView(Local(), () => { });
            Until(() => Texts(gate).Contains(LocalFormText.FirstSignInChildOnly)); Click(gate, SignInText.Apple); Until(() => opened.Count == 1);
            var state = System.Web.HttpUtility.ParseQueryString(opened[0].Query)["state"]!; var (path, port) = (state[..state.LastIndexOf('.')], state[(state.LastIndexOf('.') + 1)..]);
            using var http = new HttpClient();
            var reply = http.PostAsync($"http://127.0.0.1:{port}/{path}", new FormUrlEncodedContent(new Dictionary<string, string> { ["state"] = state, ["error"] = error })).GetAwaiter().GetResult();
            Until(() => Descendants<Button>(gate).Any(b => System.Windows.Automation.AutomationProperties.GetName(b) == SignInText.Apple) && !Texts(gate).Contains(SignInText.Waiting));
            Assert.Equal(shown, Texts(gate).Contains("サインインできませんでした（" + error + "）。"));   // Apple's code, never a token
            // the library's one line per Apple return is on this device in the app's data folder: the fields that came back and Apple's code, never the state or a token
            var line = Assert.Single(File.ReadAllLines(logFile)); Assert.Contains("state", line); Assert.Contains("error", line); Assert.DoesNotContain(path, line);
            if (shown) Assert.Contains(error, line);
            gate.Dispose();
        }
        finally { AccountStore.OpenBrowser = before; AccountStore.AppleReturnLogPath = logBefore; }
    });

    // Same-spec items of the lb0211 builds (Tronie 2026-11-24): a version mismatch tells the person to update both devices; a cancel shows nothing; a phone not signed in has its own sentence.
    [Fact]
    public void TheSentencesOfAVersionMismatchACancelAndASignInThatIsRequired()
    {
        static string? Sentence(string code, string? detail = null) => AccountView.SentenceOf(new Kitepon.LoginBilling.Desktop.LoginBillingException(code, 0, detail));
        Assert.All(new[] { "request_invalid", "other_request" }, code => Assert.Equal(LocalFormText.OutdatedPeer, Sentence(code)));
        Assert.Contains("2台とも最新版に更新", LocalFormText.OutdatedPeer);
        Assert.Null(Sentence("signin_cancelled"));
        Assert.Equal("サインインしてから、もう一度お試しください。", Sentence("signin_required"));
        Assert.Equal("サインインできませんでした（access_denied）。", Sentence("signin_failed", "access_denied"));
    }

    // Contract 1.46 (Mint, Tronie 2026-11-24): a line a return is appended to the app's log file on this device; a write that fails never throws into the sign-in.
    [Fact]
    public void TheAppleReturnLineIsAppendedToTheAppsLogFileAndAFailedWriteDoesNotThrow()
    {
        var before = AccountStore.AppleReturnLogPath; var file = Path.Combine(Path.GetTempPath(), "bt-apple-return-" + Guid.NewGuid().ToString("N"), "apple-return.log");
        try
        {
            AccountStore.AppleReturnLogPath = file;
            AccountStore.WriteAppleReturnLine("2026-11-24T10:00:00Z apple return fields=state,error error=access_denied"); AccountStore.WriteAppleReturnLine("2026-11-24T10:01:00Z apple return fields=state,id_token");
            Assert.Equal(["2026-11-24T10:00:00Z apple return fields=state,error error=access_denied", "2026-11-24T10:01:00Z apple return fields=state,id_token"], File.ReadAllLines(file));
            AccountStore.AppleReturnLogPath = Path.Combine(file, "under-a-file", "apple-return.log");   // a folder cannot be made below a file
            AccountStore.WriteAppleReturnLine("never written");
        }
        finally { AccountStore.AppleReturnLogPath = before; }
    }

    // Owner ruling 2026-11-24: a different login is a different person with its own contract; no purchase is ever linked across accounts, so no line says one exists under another account.
    [Fact]
    public void TheCardNeverSaysThatAnotherAccountHoldsAPurchase() => RunSta(() =>
    {
        var gate = new AccountGateView(Local(), () => { });
        Until(() => Texts(gate).Contains(LocalFormText.FirstSignInChildOnly));
        Assert.DoesNotContain(Texts(gate), text => text.Contains("別のアカウントで購入", StringComparison.Ordinal));
        Assert.DoesNotContain(Texts(new AccountView(Local(), () => { })), text => text.Contains("別のアカウントで購入", StringComparison.Ordinal));
        gate.Dispose();
    });

    [Fact]
    public void WhatATryEndedWithIsTheTablesSentenceAndAPcNamesThePrivateNetworkStep()
    {
        Assert.Equal(LocalFormText.Of(LocalFormOutcome.PrivateNetwork), AccountView.SentenceOf(new Kitepon.LoginBilling.Desktop.LoginBillingException("unreachable_same_wifi", 0, null)));
        Assert.Equal(LocalFormText.Failure("other_account"), AccountView.SentenceOf(new Kitepon.LoginBilling.Desktop.LoginBillingException("other_account", 0, null)));
        Assert.Null(AccountView.SentenceOf(new Kitepon.LoginBilling.Desktop.LoginBillingException("signin_cancelled", 0, null)));
        Assert.Equal(SignInText.ReturnNotReceived, AccountView.SentenceOf(new Kitepon.LoginBilling.Desktop.LoginBillingException("return_not_received", 0, null)));
    }

    [Fact]
    public void TheDeletionWordsAreRapisFinalTableWithOnlyTheStoreSentencesChangedAndTheReasonsAreTheThree()
    {
        Assert.Equal(("アカウントを削除", "アカウントを削除しますか？", "削除する", "やめる", "アカウントを削除しました"), (AccountDeletionText.Button, AccountDeletionText.ConfirmTitle, AccountDeletionText.ConfirmYes, AccountDeletionText.ConfirmNo, AccountDeletionText.ResultTitle));
        const string store = "<store>";
        Assert.Equal("この端末のBellTeamのサインインと、受け取った購読の確認を消します。決裁箱のサインインと鍵、サーバーのトークン、保存した会話の写しも消して、最初の画面に戻ります。BellTeamは、名前・メールアドレス・購入の記録を、サーバーにも運営にも持っていません。決裁箱は、サインインを終えるだけです。決裁箱のアカウントと申請は消えません。消すには、決裁箱のアプリでアカウントを削除してください。決裁箱の運営には、止めたサインインのランダムな番号も最長14日残ります。ほかの端末のサインインは、その端末で終えてください。" + store + "サーバーの会話や設定は消えません。", AccountDeletionText.ConfirmBody(store));
        Assert.Equal("この端末のサインインとデータを消しました。BellTeamの運営は、あなたに関する情報を持っていません。あなたのサーバーの会話と設定は残ります。決裁箱のアカウントは、決裁箱のアプリで削除するまで残ります。" + store, AccountDeletionText.ResultBody(store));
        Assert.Equal("アカウントの削除を終えられませんでした", AccountDeletionText.FailedTitle);
        Assert.Equal("決裁箱のサインインを消せませんでした（ネットワークにつながっていません）。つながる場所でもう一度「アカウントを削除」を押すと、続きから終えます。すでに終えた手順はそのままです。", AccountDeletionText.Failed("決裁箱のサインイン", AccountDeletionText.NoNetwork));
        Assert.Equal(AccountDeletionText.NoNetwork, MainWindow.ReasonOf(new InvalidOperationException("x", new HttpRequestException("offline"))));
        Assert.Equal(("決裁箱の運営に届きません", "処理できませんでした"), (MainWindow.ReasonOf(new Kitepon.LoginBilling.Desktop.LoginBillingException("server_error", 503, null)), MainWindow.ReasonOf(new IOException("locked"))));
        Assert.DoesNotContain("Apple Account", AccountDeletionText.Subscription + AccountDeletionText.Cancel);
    }

    [Fact]
    public void TheDeleteButtonIsTheLastItemOfTheCardAndOnlyWhereAWayToDeleteIsGiven() => RunSta(() =>
    {
        var deleted = 0; var card = new AccountView(Local(), () => deleted++);
        Assert.Equal(AccountDeletionText.Button, System.Windows.Automation.AutomationProperties.GetName(Descendants<Button>(card).Last()));   // last, below the sign-in entry
        Click(card, AccountDeletionText.Button); Assert.Equal(1, deleted);
        Assert.DoesNotContain(Descendants<Button>(new AccountView(Local())), b => System.Windows.Automation.AutomationProperties.GetName(b) == AccountDeletionText.Button);   // the first-run gate has none
        card.Dispose();
    });

    [Fact]
    public void TheHandoffQrIsDrawnFromTheGivenTextAsAMatrix() => RunSta(() =>
    {
        var qr = new QrView("bellteam://handoff/ABC", 200); qr.Measure(new Size(200, 200)); qr.Arrange(new Rect(0, 0, 200, 200));
        Assert.InRange(qr.Width, 190, 210); Assert.Equal(qr.Width, qr.ActualWidth);   // whole-pixel modules: about the size asked for
    });

    private static string[] Texts(DependencyObject root) => Descendants<TextBlock>(root).Select(text => text.Text).ToArray();
    private static void Click(DependencyObject root, string name) => Descendants<Button>(root).Single(button => System.Windows.Automation.AutomationProperties.GetName(button) == name).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    private static IEnumerable<T> Descendants<T>(DependencyObject root) where T : DependencyObject { if (root is T found) yield return found; foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()) foreach (var item in Descendants<T>(child)) yield return item; }
    private static void Pump() { var frame = new DispatcherFrame(); Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => frame.Continue = false)); Dispatcher.PushFrame(frame); }
    private static void Until(Func<bool> done) { var until = DateTime.UtcNow.AddSeconds(5); while (!done()) { if (DateTime.UtcNow > until) throw new TimeoutException(); Pump(); Thread.Sleep(2); } }
    private static void RunSta(Action action)
    {
        Exception? failure = null; var thread = new Thread(() => { try { SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher)); action(); } catch (Exception error) { failure = error; } finally { Dispatcher.CurrentDispatcher.InvokeShutdown(); } });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join(); if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
    }
}
