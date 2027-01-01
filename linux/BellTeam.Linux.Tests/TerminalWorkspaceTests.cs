using System.Globalization;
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

        using var detail = new TerminalDetailView(workspace, "rabbit", CancellationToken.None);
        using var edit = new TerminalEditorView(workspace, workspace.Terminals, workspace.Terminals.Find("rabbit"));
        var window = new Window { Width = 360, Height = 650, Content = detail };
        window.Show();
        try
        {
            window.UpdateLayout();
            Assert.Contains(detail.GetVisualDescendants().OfType<TextBlock>(), text =>
                text.Text == LinuxStrings.MemberFolderView_MemberTerminalSection_4);
            Assert.Contains(detail.GetVisualDescendants().OfType<TextBlock>(), text => text.Text == "/home/alice/saved");
            Assert.Contains(detail.GetVisualDescendants().OfType<TextBlock>(), text => text.Text == "OpenCode"); // listed by the server's AI list
            window.Content = edit;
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
            window.Content = detail;
            window.UpdateLayout();
            var path = Assert.Single(detail.GetVisualDescendants().OfType<TextBlock>(), text => text.Text == "/home/alice/workspace");
            Assert.InRange(path.Bounds.Width, 1, 360);
            Assert.DoesNotContain(detail.GetVisualDescendants().OfType<TextBlock>(), text => text.Text == "/home/alice/saved");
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

    [Fact]
    public Task TerminalEditorUsesTheRegisteredOsForFolderRefusals() => Ui.Run(async () =>
    {
        const string code = "FOLDER_NOT_PERMITTED";
        using var server = new Server { SaveRefusal = code };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1", listen: false);
        await workspace.Terminals.RefreshAsync();
        using var editor = new TerminalEditorView(workspace, workspace.Terminals, workspace.Terminals.Find("rabbit"));
        var window = new Window { Width = 360, Height = 650, Content = editor };
        window.Show();
        try
        {
            editor.Box(TerminalField.WorkspaceRoot).Text = "/home/alice/rejected";
            Dispatcher.UIThread.RunJobs();
            await editor.SaveAsync();
            var expected = MemberFolder.Words(code, TerminalOS.Linux);
            Assert.Contains(editor.GetVisualDescendants().OfType<TextBlock>(), text => text.Text == expected);
            Assert.Equal("/home/alice/saved", workspace.Terminals.Find("rabbit")?.WorkspaceRoot);
        }
        finally { window.Close(); }
    });

    [Theory]
    [InlineData(true, "FOLDER_INSIDE_GIT_REPO")]
    [InlineData(false, "FOLDER_INSIDE_GIT_REPO")]
    [InlineData(false, "FOLDER_MISSING")]
    [InlineData(false, "FOLDER_NOT_DIRECTORY")]
    [InlineData(false, "FOLDER_NOT_WRITABLE")]
    [InlineData(false, "FOLDER_NOT_PERMITTED")]
    public Task MemberEditorDisplaysLocalizedFolderRefusals(bool create, string code) => Ui.Run(async () =>
    {
        using var server = new Server { SaveRefusal = code };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1", listen: false);
        using var editor = new MemberEditorView(workspace, create ? null : "b1");
        var window = new Window { Width = 360, Height = 650, Content = editor };
        var previousCulture = CultureInfo.CurrentUICulture;
        CultureInfo.CurrentUICulture = CultureInfo.GetCultureInfo("en");
        window.Show();
        try
        {
            await editor.InitializeAsync();
            await editor.ReadyTask;
            editor.ChooseTerminalForRender("Bell", "rabbit");
            Dispatcher.UIThread.RunJobs();
            await editor.SaveAsync();
            var expected = Assert.IsType<string>(MemberFolder.Words(code, TerminalOS.Linux));
            if (code == "FOLDER_INSIDE_GIT_REPO") Assert.Contains("Choose a folder outside any repository", expected);
            var text = editor.GetVisualDescendants().OfType<TextBlock>();
            Assert.Contains(text, block => block.Text == expected);
            Assert.DoesNotContain(text, block => block.Text?.Contains(Server.RawRefusal, StringComparison.Ordinal) == true);
        }
        finally
        {
            window.Close();
            CultureInfo.CurrentUICulture = previousCulture;
        }
    });

    private sealed class Server : HttpMessageHandler
    {
        private const string Terminal = """{"terminalId":"rabbit","host":"rabbit.local","user":"alice","port":22,"os":"linux","workspaceRoot":"/home/alice/saved"}""";
        private const string Member = """{"bot":{"name":"Bell","harness":"codex","terminalId":"previous","projectRoot":"/home/old/BellTeam/bots/b1"}}""";
        private readonly HttpMessageInvoker fallback = new(new FakeServer());
        public JsonElement TerminalWrite { get; private set; }
        public JsonElement MemberWrite { get; private set; }
        public string? SaveRefusal { get; init; }
        public const string RawRefusal = "Untranslated folder refusal from the server";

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
                "/api/harness-auth" => """{"harnesses":[{"id":"opencode","name":"OpenCode","members":0}]}""",
                _ => null
            };
            if (body is null) return await fallback.SendAsync(request, token);
            var memberSave = request.Method == HttpMethod.Patch || request.Method == HttpMethod.Post && path == "/api/bots";
            if (SaveRefusal is { } code && (memberSave || request.Method == HttpMethod.Put))
                return new(HttpStatusCode.BadRequest)
                {
                    Content = new StringContent(JsonSerializer.Serialize(new { error = code, message = RawRefusal }), Encoding.UTF8, "application/json")
                };
            if (request.Method == HttpMethod.Put)
            {
                TerminalWrite = await ReadAsync(request, token);
                body = Terminal.Replace("/home/alice/saved", TerminalWrite.GetProperty("workspaceRoot").GetString()!);
            }
            if (memberSave)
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
