using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class RatchetRulesTests
{
    private const string Path = "/api/ratchet-rules";
    private const string Rule = """{"id":"no-sudo","level":"warn","when":"run","say":"sudo is not used here","fix":"run it as the owner","match":"sudo *","ok":["ls"],"bad":["sudo ls"]}""";
    private const string Mine = """{"id":"mine","level":"enforce","when":"run","say":"mine","match":"x","ok":[],"bad":["x"]}""";
    private const string Next = "hash-2";

    [Fact]
    public async Task ClientMapsTheContractAnswers()
    {
        var server = new Fixture();
        using var api = new BellApi(new Uri("http://localhost"), new StubHandler(server.HandleAsync));
        var read = await RatchetRules.ReadAsync(api);
        Assert.Equal("no-sudo", read.Builtin.Rules[0].Id);
        Assert.Equal("none", read.Custom.Hash);
        Assert.Null(Assert.Single(read.Custom.Rules).Fix);

        var check = await RatchetRules.ValidateAsync(api, "bad");
        Assert.False(check.Ok);
        Assert.Equal(new RatchetError("LEVEL", 3, "level must be one of"), Assert.Single(check.Errors));

        var saved = Assert.IsType<RatchetSave.Saved>(await RatchetRules.SaveAsync(api, "## mine", "none"));
        Assert.Equal(Next, saved.Hash);
        Assert.Equal("none", server.Puts.Last().GetProperty("expect").GetString());

        Assert.Equal(Next, Assert.IsType<RatchetSave.Conflict>(await RatchetRules.SaveAsync(api, "x", "none")).Hash);
        Assert.Equal("LEVEL", Assert.Single(Assert.IsType<RatchetSave.Invalid>(await RatchetRules.SaveAsync(api, "invalid", Next)).Errors).Code);
        var refused = await Assert.ThrowsAsync<BellApiException>(() => RatchetRules.SaveAsync(api, "", ""));
        Assert.Equal(("RATCHET_RULES_EXPECT_REQUIRED", HttpStatusCode.BadRequest), (refused.Code, refused.Status));
    }

    [Fact]
    public void SettingsShowsBuiltinReadOnlyAndSavesTheCustomTextWithConflictHandling()
    {
        RunSta(() =>
        {
            var server = new Fixture();
            using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler(server.HandleAsync)));
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var settings = new SettingsWindow(workspace);
            Await(settings.InitializeAsync(SettingsPage.Rules));
            try
            {
                Click(settings, "禁止ルール");
                Assert.Equal("標準のルール（読み取り専用）  1 件", Controls<Expander>(settings).Single().Header);
                Assert.Contains("no-sudo", Texts(settings));
                Assert.Contains("保存済みの追加ルール  1 件: mine", Texts(settings));
                var box = Controls<TextBox>(settings).Single();
                Assert.Equal("## mine", box.Text);
                Assert.False(FindButton(settings, "保存").IsEnabled);

                box.Text = "invalid";
                Click(settings, "検査");
                Assert.True(Has(settings, "3 行目: level must be one of"));
                box.Text = "## changed";
                Assert.False(Has(settings, "3 行目: level must be one of"));

                server.Conflict = true;
                Click(settings, "保存");
                Assert.True(Has(settings, "別の画面で禁止ルールが変更されました。入力は残っています。"));
                Assert.Equal("## changed", Controls<TextBox>(settings).Single().Text);
                Assert.Equal("none", server.Puts[0].GetProperty("expect").GetString());

                Click(settings, "この内容で上書き保存");
                Assert.Equal(Next, server.Puts[1].GetProperty("expect").GetString());
                Assert.Equal("## changed", server.Puts[1].GetProperty("text").GetString());
                Assert.Contains("保存しました。次の道具の呼び出しから効きます。", Texts(settings));
                Assert.False(FindButton(settings, "保存").IsEnabled);
            }
            finally { settings.Close(); }
        });
    }

    private sealed class Fixture
    {
        public bool Conflict;
        public List<JsonElement> Puts { get; } = [];

        public async Task<HttpResponseMessage> HandleAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == Path && request.Method == HttpMethod.Get)
                return StubHandler.Json("""{"builtin":{"text":"# b","rules":[""" + Rule + """]},"custom":{"text":"## mine","hash":"none","rules":[""" + Mine + """]}}""");
            if (path == Path + "/validate")
                return StubHandler.Json("""{"ok":false,"errors":[{"code":"LEVEL","line":3,"message":"level must be one of"}],"rules":[]}""");
            if (path == Path && request.Method == HttpMethod.Put)
            {
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
                var put = body.RootElement.Clone();
                Puts.Add(put);
                var text = put.GetProperty("text").GetString();
                if (put.GetProperty("expect").GetString() is not { Length: > 0 }) return StubHandler.Json("""{"error":"RATCHET_RULES_EXPECT_REQUIRED"}""", HttpStatusCode.BadRequest);
                if (text == "invalid") return StubHandler.Json("""{"error":"RATCHET_RULES_INVALID","errors":[{"code":"LEVEL","line":3,"message":"level must be one of"}]}""", HttpStatusCode.UnprocessableEntity);
                if (Conflict || text == "x") { Conflict = false; return StubHandler.Json("""{"error":"RATCHET_RULES_CONFLICT","hash":"hash-2"}""", HttpStatusCode.Conflict); }
                return StubHandler.Json("""{"ok":true,"hash":"hash-2","rules":[""" + Mine + "]}");
            }
            return StubHandler.Json(path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/bots" => ApiTests.Bots,
                "/api/queue" => ApiTests.EmptyQueue,
                "/api/rooms" => ApiTests.Rooms,
                "/api/owner" => ApiTests.Owner,
                "/api/user-rules" => """{"text":""}""",
                _ => ApiTests.Page
            });
        }
    }

    private static Button FindButton(DependencyObject view, string label) => Controls<Button>(view).First(button => Equals(button.Content, label));

    private static void Click(DependencyObject view, string label)
    {
        Controls<Button>(view).First(button => Equals(button.Content, label) && button.IsEnabled).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        for (var i = 0; i < 20; i++) { Pump(); Thread.Sleep(5); } // the stub answers on pool threads; let the continuations land
    }

    // Banners carry an icon run before the message.
    private static bool Has(DependencyObject view, string text) => Texts(view).Any(line => line.Contains(text));

    private static IEnumerable<string> Texts(DependencyObject view) => Controls<TextBlock>(view).Select(text =>
        new System.Windows.Documents.TextRange(text.ContentStart, text.ContentEnd).Text);

    private static IEnumerable<T> Controls<T>(DependencyObject root) where T : DependencyObject
    {
        if (root is T match) yield return match;
        foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>())
            foreach (var found in Controls<T>(child)) yield return found;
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
