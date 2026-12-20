using System.Net;
using System.Text;
using System.Text.Json;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// The MCP page (the Core client is Anis's): commercial rows read-only, personal rows with 削除 / badges, add form posts the typed body, 再同期 when the last sync failed.
public sealed class McpInventoryViewTests
{
    private const string Commercial = """{"id":"bellteam","name":"BellTeam","origin":"commercial","editable":false,"managedBy":"builtin","transport":"http","harnesses":["claude"],"status":"active","summary":"core tools"}""";
    private const string Mine = """{"id":"mine","name":"Mine","origin":"personal","editable":true,"managedBy":"personal_registry","transport":"stdio","harnesses":["codex"],"status":"active","summary":"","envKeys":["K"]}""";
    private const string Host = """{"id":"hosty","name":"Hosty","origin":"personal","editable":false,"managedBy":"host_file","transport":"stdio","harnesses":[],"status":"active","summary":""}""";

    [Fact]
    public Task SeparatesCommercialFromPersonalAddsDeletesAndResyncs() => Ui.Run(async () =>
    {
        var server = new Server();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var view = new McpInventoryView(workspace, CancellationToken.None, _ => { });
        var window = new Window { Content = view, Width = 480, Height = 1200 };
        window.Show();
        try
        {
            await view.LoadAsync();
            Layout();
            Assert.True(Contains(LinuxStrings.SettingsMcp_CommercialHeader));
            Assert.True(Contains(LinuxStrings.SettingsMcp_PersonalHeader));
            Assert.True(Contains(LinuxStrings.SettingsMcp_HostFile));
            Assert.Single(window.GetVisualDescendants().OfType<Button>(), button => Equals(button.Content, LinuxStrings.SettingsMcp_Delete)); // only the editable personal row
            Assert.True(Contains(LinuxStrings.SettingsMcp_SyncFailed("boom")));

            await Click(LinuxStrings.SettingsMcp_Resync);
            Assert.Equal(1, server.Syncs);

            await Click(LinuxStrings.SettingsMcp_Add);
            var boxes = window.GetVisualDescendants().OfType<TextBox>().ToArray();
            Box(LinuxStrings.SettingsMcp_FieldId).Text = "new-one"; Box(LinuxStrings.SettingsMcp_FieldName).Text = "New One";
            Box(LinuxStrings.SettingsMcp_FieldCommand).Text = "npx"; Box(LinuxStrings.SettingsMcp_FieldArgs).Text = "-y\nfoo";
            Layout();
            await Click(LinuxStrings.SettingsMcp_Submit);
            Assert.Equal("new-one", server.Posts[0].GetProperty("id").GetString());
            Assert.Equal("stdio", server.Posts[0].GetProperty("transport").GetString());
            Assert.Equal(2, server.Posts[0].GetProperty("args").GetArrayLength());

            await Click(LinuxStrings.SettingsMcp_Delete);
            Assert.Empty(server.Deletes);
            await Click(LinuxStrings.SettingsMcp_DeleteConfirm);
            Assert.Equal(["mine"], server.Deletes);
        }
        finally { window.Close(); }

        TextBox Box(string hint) => window.GetVisualDescendants().OfType<TextBox>().First(box => box.PlaceholderText == hint);
        Button Button(string label) => window.GetVisualDescendants().OfType<Button>().First(button => Equals(button.Content, label));
        async Task Click(string label)
        {
            var button = Button(label);
            Assert.True(button.IsEffectivelyEnabled);
            button.RaiseEvent(new RoutedEventArgs(Avalonia.Controls.Button.ClickEvent));
            for (var i = 0; i < 20; i++) { await Task.Delay(25); Dispatcher.UIThread.RunJobs(); }
            Layout();
        }
        void Layout() { Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); }
        bool Contains(string label) => window.GetVisualDescendants().OfType<TextBlock>().Any(text => text.Text?.Contains(label, StringComparison.Ordinal) == true);
    });

    private sealed class Server : HttpMessageHandler
    {
        public int Syncs;
        public List<JsonElement> Posts { get; } = [];
        public List<string> Deletes { get; } = [];
        private bool failed = true;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/api/mcp-servers" && request.Method == HttpMethod.Get)
            {
                var mine = Deletes.Count == 0 ? "," + Mine : "";
                var sync = failed ? """{"state":"apply_failed","lastAppliedAt":null,"error":"boom"}""" : """{"state":"synced","lastAppliedAt":"2026-12-20T13:20:00.000Z","error":null}""";
                return Json(HttpStatusCode.OK, """{"schema":"bellteam.mcp-inventory.v1","items":[""" + Commercial + mine + "," + Host + """],"sync":""" + sync + "}");
            }
            if (path == "/api/mcp-servers/sync" && request.Method == HttpMethod.Post) { Syncs++; failed = false; return Json(HttpStatusCode.OK, """{"sync":{"state":"synced"}}"""); }
            if (path == "/api/mcp-servers" && request.Method == HttpMethod.Post)
            {
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
                Posts.Add(body.RootElement.Clone());
                return Json(HttpStatusCode.Created, "{}");
            }
            if (path.StartsWith("/api/mcp-servers/") && request.Method == HttpMethod.Delete) { Deletes.Add(path["/api/mcp-servers/".Length..]); return Json(HttpStatusCode.OK, """{"removed":"mine"}"""); }
            return Json(HttpStatusCode.NotFound, "{}");
        }

        private static HttpResponseMessage Json(HttpStatusCode status, string body) => new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }
}
