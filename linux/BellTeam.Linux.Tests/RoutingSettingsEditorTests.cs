using System.Net;
using System.Text;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class RoutingSettingsEditorTests
{
    private static string Routing(string revision, string priority = "typesafe", bool typesafe = true, string state = "normal") =>
        $$$"""{"schema":"bellteam.routing-settings.v1","revision":"{{{revision}}}","providers":{"typesafe":{"configured":{{{(typesafe ? "true" : "false")}}}},"gemini":{"configured":false}},"priority":"{{{priority}}}","features":{"roomRouting":true,"cloneOffload":false},"runtime":{"state":"{{{state}}}","message":"切り替え中です","cooldownUntil":null},"error":null}""";

    private sealed class Server(bool old = false, bool conflict = false, string state = "normal") : HttpMessageHandler
    {
        public readonly List<string> Writes = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.PathAndQuery;
            var status = HttpStatusCode.OK; string? body;
            if (request.Method == HttpMethod.Patch)
            {
                Writes.Add(path + " " + await request.Content!.ReadAsStringAsync(cancellationToken));
                if (conflict && Writes.Count == 1) { status = HttpStatusCode.Conflict; body = $$$"""{"error":{"code":"ROUTING_REVISION_CONFLICT"},"routing":{{{Routing("r2", "gemini")}}}}"""; }
                else body = $$$"""{"routing":{{{Routing("r3")}}}}""";
            }
            else body = path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit" => """{"bots":[]}""",
                "/api/rooms?avatar=omit" => """{"rooms":[]}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => """{"owner":{"name":"利用者"}}""",
                "/api/settings" => """{"settings":[{"id":"routing","title":"サーバーの名前","enabled":true,"status":"enabled","fields":[{"key":"apiKey","label":"APIキー","secret":true,"configured":true}]}]}""",
                "/api/settings/routing" when !old => $$$"""{"routing":{{{Routing("r1", state: state)}}}}""",
                _ => null
            };
            return body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }
    }

    private static T ById<T>(Control root, string id) where T : Control => root.GetVisualDescendants().OfType<T>().Single(control => AutomationProperties.GetAutomationId(control) == id);
    private static string[] Shown(Control root) => root.GetVisualDescendants().OfType<TextBlock>().Where(text => text.IsEffectivelyVisible).Select(text => text.Text ?? "").ToArray();
    private static void Save(Control page) => page.GetVisualDescendants().OfType<Button>().Single(button => button.Content as string == "保存").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    private static async Task Until(Func<bool> done)
    {
        for (var round = 0; round < 100 && !done(); round++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(20); }
        Assert.True(done());
    }

    private static async Task<(LinuxWorkspace, Control, Window)> Open(Server server)
    {
        var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var editor = new RoutingSettingsEditor(workspace, "振り分け専用 AI");
        var page = editor.AsPage(() => { }, keepActions: true);
        var window = new Window { Content = page, Width = 700, Height = 900 }; window.Show();
        Assert.True(await editor.InitializeAsync());
        Dispatcher.UIThread.RunJobs();
        return (workspace, page, window);
    }

    [Fact]
    public Task RemovingTheLastKeyTurnsBothSwitchesOff() => Ui.Run(async () =>
    {
        var server = new Server(state: "fallback");
        var (workspace, page, window) = await Open(server);
        using var _ = workspace;
        Assert.Contains("有効", Shown(page));
        Assert.Contains("切り替え中です", Shown(page));
        var room = ById<CheckBox>(page, "routing-room");
        ById<CheckBox>(page, "routing-typesafe-remove").IsChecked = true;
        Assert.False(room.IsEnabled); Assert.False(room.IsChecked);
        // A key typed in the other field keeps what was chosen.
        ById<TextBox>(page, "routing-gemini-key").Text = "paid-key"; Dispatcher.UIThread.RunJobs();
        Assert.True(room.IsEnabled); Assert.True(room.IsChecked);
        ById<TextBox>(page, "routing-gemini-key").Text = "";  Dispatcher.UIThread.RunJobs();
        Save(page);
        await Until(() => server.Writes.Count == 1);
        Assert.Equal("""/api/settings/routing {"revision":"r1","typesafeApiKey":"","priority":"typesafe","features":{"roomRouting":false,"cloneOffload":false}}""", server.Writes[0]);
        window.Close();
    });

    [Fact]
    public Task AConflictKeepsTheDraftAndSavesItOnTheNewRevision() => Ui.Run(async () =>
    {
        var server = new Server(conflict: true);
        var (workspace, page, window) = await Open(server);
        using var _ = workspace;
        Assert.DoesNotContain("切り替え中です", Shown(page));
        var key = ById<TextBox>(page, "routing-gemini-key"); key.Text = " paid-key "; Dispatcher.UIThread.RunJobs();
        ById<CheckBox>(page, "routing-clone").IsChecked = true;
        Save(page);
        await Until(() => Shown(page).Any(text => text.StartsWith("別の端末で")));
        Assert.Equal(" paid-key ", key.Text);
        Assert.Equal("gemini", Assert.IsType<FormOption>(ById<ComboBox>(page, "routing-priority").SelectedItem).Id);
        Save(page);
        await Until(() => server.Writes.Count == 2);
        Assert.Equal("""/api/settings/routing {"revision":"r2","geminiApiKey":"paid-key","priority":"gemini","features":{"roomRouting":true,"cloneOffload":true}}""", server.Writes[1]);
        await Until(() => string.IsNullOrEmpty(key.Text));
        window.Close();
    });

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public Task TheRowOpensTheDedicatedPageAndAnOlderServerTheGenericOne(bool old) => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server(old)));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var settings = new SettingsWindow(workspace); settings.Show();
        await settings.InitializeAsync(SettingsPage.Summary);
        Dispatcher.UIThread.RunJobs();
        var row = settings.GetVisualDescendants().OfType<Border>().Single(border => AutomationProperties.GetName(border) == "振り分け専用 AI");
        row.RaiseEvent(new Avalonia.Input.KeyEventArgs { RoutedEvent = Avalonia.Input.InputElement.KeyDownEvent, Key = Avalonia.Input.Key.Enter });
        await Until(() => Shown(settings).Contains(old ? "サーバーの名前" : "ルーム応答の振り分け") || !old && settings.GetVisualDescendants().OfType<CheckBox>().Any(box => AutomationProperties.GetAutomationId(box) == "routing-room"));
        Assert.Equal(!old, settings.GetVisualDescendants().OfType<CheckBox>().Any(box => AutomationProperties.GetAutomationId(box) == "routing-room"));
        settings.Close();
    });
}
