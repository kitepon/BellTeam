using System.Net;
using System.Text;
using System.Text.Json;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class TerminalWorkspaceTests
{
    [Fact]
    public Task TerminalEditorSavesTheFolderChosenAtPhoneWidth() => Ui.Run(async () =>
    {
        using var server = new Server();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1", listen: false);
        await workspace.Terminals.RefreshAsync();

        using var add = new TerminalEditorView(workspace, workspace.Terminals, null);
        add.Box(TerminalField.User).Text = "alice";
        Dispatcher.UIThread.RunJobs();
        Assert.Equal("/Users/alice/BellTeam", add.WorkspacePath);
        TerminalParts.Select(add.OsPicker, TerminalOS.Linux);
        Assert.Equal("/home/alice/BellTeam", add.WorkspacePath);
        TerminalParts.Select(add.OsPicker, TerminalOS.Windows);
        Assert.Equal(@"C:\Users\alice\BellTeam", add.WorkspacePath);

        using var edit = new TerminalEditorView(workspace, workspace.Terminals, workspace.Terminals.Find("rabbit"));
        var window = new Window { Width = 360, Height = 650, Content = edit };
        window.Show();
        try
        {
            Assert.Equal("/home/alice/saved", edit.WorkspacePath);
            await edit.OpenPickerAsync();
            window.UpdateLayout();
            var picker = Assert.IsType<FolderPickerView>(edit.FolderPicker);
            Assert.InRange(picker.Bounds.Width, 1, 360);
            Assert.False(edit.CanSave);
            Assert.Equal("/home/alice", picker.Model.Listed?.Path);
            await picker.Model.OpenAsync("/home/alice/workspace");
            Dispatcher.UIThread.RunJobs();
            window.UpdateLayout();
            var use = picker.GetVisualDescendants().OfType<Control>().Single(control => AutomationProperties.GetName(control) == LinuxStrings.MemberFolderView_Listed_4);
            use.RaiseEvent(new KeyEventArgs { RoutedEvent = InputElement.KeyDownEvent, Key = Key.Enter });
            Assert.Null(edit.FolderPicker);
            Assert.Equal("/home/alice/workspace", edit.WorkspacePath);
            Assert.Equal(JsonValueKind.Undefined, server.TerminalWrite.ValueKind);
            await edit.SaveAsync();
            Assert.Equal("/home/alice/workspace", server.TerminalWrite.GetProperty("workspaceRoot").GetString());
        }
        finally { window.Close(); }
    });

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public Task MemberSaveSendsOnlyTheSelectedTerminalForTheBinding(bool create) => Ui.Run(async () =>
    {
        using var server = new Server();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1", listen: false);
        using var editor = new MemberEditorView(workspace, create ? null : "b1");
        var window = new Window { Content = editor };
        window.Show();
        try
        {
            await editor.InitializeAsync();
            await editor.ReadyTask;
            Assert.DoesNotContain(editor.GetVisualDescendants().OfType<Control>(), control =>
                AutomationProperties.GetName(control) == LinuxStrings.MemberFolderView_MemberTerminalSection_6);
            editor.ChooseTerminalForRender("Bell", "rabbit");
            Dispatcher.UIThread.RunJobs();
            await editor.SaveAsync();
            Assert.Equal("rabbit", server.MemberWrite.GetProperty("terminalId").GetString());
            Assert.False(server.MemberWrite.TryGetProperty("projectRoot", out _));
            Assert.False(server.MemberWrite.TryGetProperty("createFolder", out _));
        }
        finally { window.Close(); }
    });

    private sealed class Server : HttpMessageHandler
    {
        private const string Terminal = """{"terminalId":"rabbit","host":"rabbit.local","user":"alice","port":22,"os":"linux","workspaceRoot":"/home/alice/saved"}""";
        private const string Member = """{"bot":{"name":"Bell","harness":"codex","terminalId":"previous","projectRoot":"/home/old/BellTeam/bots/b1"}}""";
        private readonly HttpMessageInvoker fallback = new(new FakeServer());
        public JsonElement TerminalWrite { get; private set; }
        public JsonElement MemberWrite { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            var body = path switch
            {
                "/api/terminals" => """{"terminals":[""" + Terminal + "]}",
                "/api/terminals/rabbit" => Terminal,
                "/api/terminals/rabbit/folders" when request.RequestUri.Query.Length == 0 => """{"terminalId":"rabbit","home":"/home/alice","path":"/home/alice","entries":[{"name":"workspace","path":"/home/alice/workspace"}]}""",
                "/api/terminals/rabbit/folders" => """{"terminalId":"rabbit","home":"/home/alice","path":"/home/alice/workspace","parent":"/home/alice","entries":[]}""",
                "/api/bots" or "/api/bots/b1" => Member,
                "/api/models" => """{"models":{}}""",
                _ => null
            };
            if (body is null) return await fallback.SendAsync(request, token);
            if (request.Method == HttpMethod.Put)
                TerminalWrite = await ReadAsync(request, token);
            if (request.Method == HttpMethod.Patch || request.Method == HttpMethod.Post && path == "/api/bots")
                MemberWrite = await ReadAsync(request, token);
            return new(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }

        private static async Task<JsonElement> ReadAsync(HttpRequestMessage request, CancellationToken token)
        {
            using var document = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
            return document.RootElement.Clone();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) fallback.Dispose();
            base.Dispose(disposing);
        }
    }
}
