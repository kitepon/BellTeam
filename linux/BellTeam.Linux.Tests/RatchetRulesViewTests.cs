using System.Net;
using System.Text;
using System.Text.Json;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// The Prohibition Rules view (the Core client itself is covered by the Windows RatchetRulesTests): built-in rules read-only, custom text edited, validate / conflict / overwrite / saved feedback.
public sealed class RatchetRulesViewTests
{
    private const string Rule = """{"id":"no-sudo","level":"warn","when":"run","say":"sudo is not used here","fix":"run it as the owner","match":"sudo *","ok":["ls"],"bad":["sudo ls"]}""";
    private const string Mine = """{"id":"mine","level":"enforce","when":"run","say":"mine","match":"x","ok":[],"bad":["x"]}""";

    [Fact]
    public Task ShowsBuiltinReadOnlyAndSavesTheCustomTextWithConflictHandling() => Ui.Run(async () =>
    {
        var server = new Server();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var editor = new RatchetRulesEditor(workspace, CancellationToken.None, _ => { });
        var window = new Window { Content = editor, Width = 420, Height = 900 };
        window.Show();
        try
        {
            await editor.LoadAsync();
            Layout();
            Assert.Equal(LinuxStrings.SettingsRatchetRules_BuiltinHeader(1), window.GetVisualDescendants().OfType<Expander>().Single().Header);
            window.GetVisualDescendants().OfType<Expander>().Single().IsExpanded = true;
            Layout();
            Assert.True(Contains("no-sudo"));
            Assert.True(Contains(LinuxStrings.SettingsRatchetRules_CustomNow(1, "mine")));
            var box = window.GetVisualDescendants().OfType<TextBox>().Single();
            Assert.Equal("## mine", box.Text);
            Assert.False(Button(LinuxStrings.EditorForm_SaveLabel_1).IsEnabled);

            box.Text = "invalid";
            await Click(LinuxStrings.SettingsRatchetRules_Validate);
            Assert.True(Contains(LinuxStrings.SettingsRatchetRules_ErrorLine(3, "level must be one of")), string.Join(" | ", window.GetVisualDescendants().OfType<TextBlock>().Select(t => t.Text)));
            box.Text = "## changed";
            Layout();
            Assert.False(Contains(LinuxStrings.SettingsRatchetRules_ErrorLine(3, "level must be one of")));

            server.Conflict = true;
            await Click(LinuxStrings.EditorForm_SaveLabel_1);
            Assert.True(Contains(LinuxStrings.SettingsRatchetRules_Conflict));
            Assert.Equal("## changed", box.Text);
            Assert.Equal("none", server.Puts[0].GetProperty("expect").GetString());

            await Click(LinuxStrings.SettingsRatchetRules_Overwrite);
            Assert.Equal("hash-2", server.Puts[1].GetProperty("expect").GetString());
            Assert.Equal("## changed", server.Puts[1].GetProperty("text").GetString());
            Assert.True(Contains(LinuxStrings.SettingsRatchetRules_Saved));
            Assert.False(Button(LinuxStrings.EditorForm_SaveLabel_1).IsEnabled);
        }
        finally { window.Close(); }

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

    [Fact]
    public Task ARefusedReadStopsRetrying() => Ui.Run(async () =>
    {
        var server = new Server { Status = HttpStatusCode.Forbidden };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var editor = new RatchetRulesEditor(workspace, CancellationToken.None, _ => { });
        var window = new Window { Content = editor }; window.Show();
        try
        {
            await editor.LoadAsync();
            Dispatcher.UIThread.RunJobs();
            Assert.Contains(window.GetVisualDescendants().OfType<TextBlock>(), text => text.Text == LinuxStrings.SettingsRatchetRules_Denied);
            Assert.Equal(1, server.Reads);
            await Task.Delay(200);
            Assert.Equal(1, server.Reads);
        }
        finally { window.Close(); }
    });

    private sealed class Server : HttpMessageHandler
    {
        public bool Conflict, Busy;
        public HttpStatusCode Status = HttpStatusCode.OK;
        public int Reads;
        public List<JsonElement> Puts { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/api/ratchet-rules" && request.Method == HttpMethod.Get)
            {
                Reads++;
                if (Status != HttpStatusCode.OK) return Json(Status, """{"error":"RATCHET_RULES_OWNER_REQUIRED"}""");
                return Json(HttpStatusCode.OK, """{"builtin":{"text":"# b","rules":[""" + Rule + """]},"custom":{"text":"## mine","hash":"none","rules":[""" + Mine + """]}}""");
            }
            if (path == "/api/ratchet-rules/validate")
                return Json(HttpStatusCode.OK, """{"ok":false,"errors":[{"code":"LEVEL","line":3,"message":"level must be one of"}],"rules":[]}""");
            if (path == "/api/ratchet-rules" && request.Method == HttpMethod.Put)
            {
                Busy = true;
                using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
                Puts.Add(body.RootElement.Clone());
                try
                {
                    if (Conflict) { Conflict = false; return Json(HttpStatusCode.Conflict, """{"error":"RATCHET_RULES_CONFLICT","hash":"hash-2"}"""); }
                    return Json(HttpStatusCode.OK, """{"ok":true,"hash":"hash-3","rules":[""" + Mine + """]}""");
                }
                finally { Busy = false; }
            }
            return Json(HttpStatusCode.NotFound, "{}");
        }

        private static HttpResponseMessage Json(HttpStatusCode status, string body) => new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }
}
