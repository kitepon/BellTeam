using System.Net;
using System.Text;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// The "Language AIs speak" item on the display page (owner-language.md "Settings item").
public sealed class OwnerLanguageTests
{
    private sealed class Server(string? language, bool refuse = false) : HttpMessageHandler
    {
        public readonly List<string> Writes = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.PathAndQuery;
            static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) => new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
            var owner = language is null ? """{"owner":{"name":"u"}}""" : "{\"owner\":{\"name\":\"u\",\"language\":\"" + language + "\"}}";
            if (request.Method == HttpMethod.Patch && path == "/api/owner")
            {
                Writes.Add(await request.Content!.ReadAsStringAsync(token));
                return refuse ? Json("""{"error":"OWNER_LANGUAGE_INVALID"}""", HttpStatusCode.BadRequest) : Json("""{"owner":{"name":"u","language":"ja"}}""");
            }
            return path switch
            {
                "/api/session" => Json("""{"authenticated":true,"authMode":"local"}"""),
                "/api/setup" => Json("""{"phase":"ready","harnesses":[],"complete":true}"""),
                "/api/bots?avatar=omit" => Json("""{"bots":[]}"""),
                "/api/rooms?avatar=omit" => Json("""{"rooms":[]}"""),
                "/api/queue" => Json("""{"items":[]}"""),
                "/api/owner" or "/api/owner?avatar=omit" => Json(owner),
                _ => new HttpResponseMessage(HttpStatusCode.NotFound)
            };
        }
    }

    private static async Task Settle() { for (var round = 0; round < 20; round++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(10); } }

    private static async Task Display(Server server, Func<SettingsWindow, Task> check)
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var settings = new SettingsWindow(workspace); settings.Show();
        await settings.InitializeAsync(SettingsPage.Display); await Settle();
        await check(settings);
        settings.Close();
    }

    private static ComboBox? Item(SettingsWindow settings) => settings.GetVisualDescendants().OfType<ComboBox>().SingleOrDefault(combo => AutomationProperties.GetName(combo) == "AIが話す言語");

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("fr")]
    public Task TheItemShowsOnlyWhenTheServerHasTheSettingAndShowsTheStoredValue(string? stored) => Ui.Run(() => Display(new Server(stored), settings =>
    {
        Assert.Equal(stored, Item(settings)?.SelectedId());
        return Task.CompletedTask;
    }));

    [Theory]
    [InlineData(false, "ja")]
    [InlineData(true, "fr")]
    public Task AChoiceSavesOnlyTheLanguageAndAnErrorPutsTheStoredValueBack(bool refuse, string shown)
    {
        var server = new Server("fr", refuse);
        return Ui.Run(() => Display(server, async settings =>
        {
            var combo = Item(settings)!;
            combo.SelectId("ja"); await Settle();
            Assert.Equal("""{"language":"ja"}""", Assert.Single(server.Writes));
            Assert.Equal(shown, combo.SelectedId());
            Assert.True(combo.IsEnabled);
        }));
    }
}
