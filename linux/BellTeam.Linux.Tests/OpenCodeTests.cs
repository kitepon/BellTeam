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

    private sealed class Server(bool offered) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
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
}
