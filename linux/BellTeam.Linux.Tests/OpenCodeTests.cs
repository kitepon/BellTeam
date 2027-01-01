using System.Net;
using System.Text;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// OpenCode seats: the CLI picker and the credit switch appear only when the server lists them.
public sealed class OpenCodeTests
{
    private const string Models = """{"models":{"codex":{"efforts":[],"models":[{"id":"gpt","efforts":[],"display_name":"GPT"}]},"opencode":{"efforts":[],"models":[{"id":"google-ai-plan/gemini","efforts":[],"fuel":"trial","display_name":"Gemini（お試し）"}]}}}""";

    private sealed class Server(bool offered, bool silentRows = false) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (silentRows && request.RequestUri!.PathAndQuery == "/api/harness-auth") return new TaskCompletionSource<HttpResponseMessage>().Task.WaitAsync(cancellationToken);
            var body = request.RequestUri!.PathAndQuery switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit" => """{"bots":[]}""",
                "/api/rooms?avatar=omit" => """{"rooms":[]}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => """{"owner":{"name":"利用者"}}""",
                "/api/models" => offered ? Models : """{"models":{}}""",
                "/api/harness-auth" => """{"harnesses":[]}""",
                "/api/settings" => offered ? """{"settings":[{"id":"openCodeCredit","title":"100ドル枠を使う","enabled":false,"status":"disabled","fields":[]}]}""" : """{"settings":[]}""",
                _ => null
            };
            return Task.FromResult(body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    // The key guide, the data terms and the terminal sign-in of the commercial contract.
    private sealed class Commercial : HttpMessageHandler
    {
        public readonly List<string> Writes = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.PathAndQuery;
            if (request.Method != HttpMethod.Get) Writes.Add(request.Method + " " + path + " " + await request.Content!.ReadAsStringAsync(cancellationToken));
            const string setting = """{"id":"openCodeApiKey","title":"Google APIキー","enabled":true,"status":"enabled","guide":{"steps":["手順1"],"link":{"label":"キーを作る","url":"https://aistudio.google.com/apikey"}},"fields":[{"key":"apiKey","label":"APIキー","secret":true,"configured":true,"required":true}]}""";
            var body = path switch
            {
                "/api/harness-auth?terminalId=rabbit" => """{"harnesses":[]}""",
                "/api/settings" => $$"""{"settings":[{{setting}}]}""",
                "/api/settings/openCodeApiKey" => $$"""{"setting":{{setting}}}""",
                _ when path.StartsWith("/api/harness-auth/opencode") => """{"harness":"opencode","terminalId":"rabbit","startTerms":"利用条件","auth":null}""",
                _ => null
            };
            return body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }
    }

    [Fact]
    public Task TheKeyGuideShowsAndRemovingTheRequiredKeyTurnsTheFeatureOff() => Ui.Run(async () =>
    {
        var server = new Commercial();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var editor = new FeatureEditor(workspace, "openCodeApiKey", "Google APIキー");
        var page = editor.AsPage(() => { }, keepActions: true);
        await editor.InitializeAsync();
        var window = new Window { Content = page }; window.Show();
        Assert.Contains("手順1", Shown(page));
        Assert.Contains(page.GetVisualDescendants().OfType<Button>(), button => button.Content is TextBlock { Text: "キーを作る", TextWrapping: Avalonia.Media.TextWrapping.Wrap });
        page.GetVisualDescendants().OfType<CheckBox>().Last().IsChecked = true; // remove the saved key
        page.GetVisualDescendants().OfType<Button>().Single(button => button.Content as string == "保存").RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Button.ClickEvent));
        for (var round = 0; round < 100 && server.Writes.Count == 0; round++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(20); }
        Assert.Equal("PATCH /api/settings/openCodeApiKey {\"values\":{\"apiKey\":\"\"},\"enabled\":false}", Assert.Single(server.Writes));
        window.Close();
    });

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public Task ASignInStartsOnlyAfterTheDataTermsAreAgreed(bool agreed) => Ui.Run(async () =>
    {
        var server = new Commercial();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var asked = new List<string>();
        var window = new HarnessAuthenticationWindow(workspace, new("opencode", "OpenCode", 0, null), confirm: text => { asked.Add(text); return Task.FromResult(agreed); }, terminalId: "rabbit");
        await window.InitializeAsync(); // the terms arrive with the snapshot, as on a terminal's page
        await window.StartAsync();
        Assert.Equal(["利用条件"], asked);
        Assert.Equal(agreed ? ["POST /api/harness-auth/opencode/start?terminalId=rabbit {\"terms_shown\":true}"] : [], server.Writes);
        window.Close();
    });

    // An unreachable terminal: the list still carries the terms, the status is refused.
    private sealed class Unreachable : HttpMessageHandler
    {
        public readonly List<string> Writes = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.PathAndQuery;
            if (request.Method != HttpMethod.Get) Writes.Add(request.Method + " " + path + " " + await request.Content!.ReadAsStringAsync(cancellationToken));
            if (path == "/api/harness-auth?terminalId=rabbit") return new(HttpStatusCode.OK) { Content = new StringContent("""{"harnesses":[{"id":"opencode","name":"OpenCode","members":0,"startTerms":"利用条件"}]}""", Encoding.UTF8, "application/json") };
            return new(HttpStatusCode.ServiceUnavailable) { Content = new StringContent("""{"error":"端末に接続できませんでした。"}""", Encoding.UTF8, "application/json") };
        }
    }

    [Fact]
    public Task TheTermsShowFromATerminalThatAnswersNoStatus() => Ui.Run(async () =>
    {
        var server = new Unreachable();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var asked = new List<string>();
        var window = new HarnessAuthenticationWindow(workspace, new("opencode", "OpenCode", 0, null), confirm: text => { asked.Add(text); return Task.FromResult(false); }, terminalId: "rabbit");
        await window.InitializeAsync();
        await window.StartAsync();
        Assert.Equal(["利用条件"], asked);
        Assert.Empty(server.Writes);
        window.Close();
    });

    private static string[] Shown(Control root) => root.GetVisualDescendants().OfType<TextBlock>().Where(text => text.IsEffectivelyVisible).Select(text => text.Text ?? "").ToArray();

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public Task OpenCodeAndItsSwitchShowOnlyWhenTheServerListsThem(bool offered) => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server(offered)));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);

        var picker = new ModelPicker(new BotSettings { Name = "a", Harness = "codex" }); var host = new Window { Content = picker }; host.Show();
        await picker.LoadAsync(workspace.Management, CancellationToken.None); Dispatcher.UIThread.RunJobs();
        var cli = picker.GetVisualDescendants().OfType<ComboBox>().Single(combo => AutomationProperties.GetName(combo) == "CLI");
        Assert.Equal(offered, cli.Items.OfType<FormOption>().Any(option => option is { Id: "opencode", Label: "OpenCode" }));
        host.Close();

        var settings = new SettingsWindow(workspace); settings.Show();
        await settings.InitializeAsync(SettingsPage.Ai);
        for (var round = 0; round < 20; round++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(10); }
        Assert.Equal(offered, Shown(settings).Contains("100ドル枠を使う"));
        settings.Close();
    });

    [Fact]
    public Task TheOpenCodeCardDoesNotWaitForTheAiRows() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server(true, silentRows: true)));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var settings = new SettingsWindow(workspace); settings.Show();
        _ = settings.InitializeAsync(SettingsPage.Ai);
        for (var round = 0; round < 50; round++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(10); }
        Assert.Contains("100ドル枠を使う", Shown(settings));
        settings.Close();
    });
}
