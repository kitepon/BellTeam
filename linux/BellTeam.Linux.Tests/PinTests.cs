using System.Net;
using System.Text;
using Avalonia.Automation.Peers;
using Avalonia.Automation.Provider;
using Avalonia.Controls;
using Avalonia.Controls.Shapes;
using Avalonia.LogicalTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// a480-pin-linux (members/profiles.md): pinned members come first by pinnedAt, then the old order; right-click pins/unpins with PATCH /api/bots/:id {pinned}.
public sealed class PinTests
{
    private sealed class Server : HttpMessageHandler
    {
        public string? Patch;
        public string Rooms = """{"rooms":[]}""";
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.PathAndQuery;
            if (request.Method == HttpMethod.Patch) Patch = path + " " + await request.Content!.ReadAsStringAsync(cancellationToken);
            static string Bot(string id, string at, string? pinned) => $$"""{"id":"{{id}}","name":"{{id}}","displayName":"{{id}}","online":true,"recent":{"id":"m-{{id}}","at":"{{at}}","message":"x","direction":"incoming"},"pinnedAt":{{(pinned is null ? "null" : "\"" + pinned + "\"")}}}""";
            var body = path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit&profile=omit" => "{\"bots\":[" + string.Join(",", Bot("new", "2026-11-21T09:00:00Z", null), Bot("second", "2026-11-01T00:00:00Z", "2026-11-21T02:00:00Z"), Bot("first", "2026-10-01T00:00:00Z", "2026-11-21T01:00:00Z"), Bot("old", "2026-09-01T00:00:00Z", null)) + "]}",
                "/api/rooms?avatar=omit" => Rooms,
                "/api/rooms/plain" => """{"room":{"id":"plain","name":"plain","memberIds":[],"pinned":true}}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => """{"owner":{"name":"利用者"}}""",
                "/api/bots/new" => """{"bot":{"id":"new","name":"new","harness":"codex","session":"s","pinnedAt":"2026-11-21T03:00:00Z"}}""",
                _ => null
            };
            return body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }
    }

    [Fact]
    public Task RoomRowsShowTheMembersLampAndPinOnlyWhenTheServerKnowsPinning() => Ui.Run(async () =>
    {
        var server = new Server { Rooms = """{"rooms":[{"id":"older","name":"older","memberIds":["new"]},{"id":"plain","name":"plain","memberIds":[],"pinned":false}]}""" };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        ConversationRow Row(string id) => new(workspace, workspace.Entries.Single(entry => entry.Target.Id == id), _ => { });
        var older = Row("older");
        Assert.Null(older.ContextMenu);
        Assert.Same(BellTheme.Mint, older.GetLogicalDescendants().OfType<Ellipse>().Single(dot => dot.IsVisible).Fill);
        var item = Assert.IsType<MenuItem>(Assert.Single(Row("plain").ContextMenu!.Items));
        Assert.Equal("ピン留め", item.Header);
        item.RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(MenuItem.ClickEvent));
        for (var round = 0; round < 100 && server.Patch is null; round++) { Avalonia.Threading.Dispatcher.UIThread.RunJobs(); await Task.Delay(20); }
        Assert.Equal("/api/rooms/plain {\"pinned\":true}", server.Patch);
    });

    [Fact]
    public Task ReleasingAfterTheRowMenuOpenedDoesNotOpenTheConversation() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server()));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var opened = 0;
        var row = new ConversationRow(workspace, workspace.Entries[0], _ => opened++);
        var window = new Window { Content = row }; window.Show();
        var press = (IInvokeProvider)ControlAutomationPeer.CreatePeerForElement(row);
        press.Invoke();
        row.ContextMenu!.Open(row); Avalonia.Threading.Dispatcher.UIThread.RunJobs();
        press.Invoke();
        Avalonia.Threading.Dispatcher.UIThread.RunJobs();
        Assert.Equal(1, opened);
        row.ContextMenu.Close(); window.Close();
    });

    [Fact]
    public Task PinnedMembersComeFirstByPinTimeAndTheRowMenuPinsAndUnpins() => Ui.Run(async () =>
    {
        var server = new Server();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        Assert.Equal(["first", "second", "new", "old"], workspace.Entries.Select(entry => entry.Target.Id));
        var row = new ConversationRow(workspace, workspace.Entries.Single(entry => entry.Target.Id == "new"), _ => { });
        var item = Assert.IsType<MenuItem>(Assert.Single(row.ContextMenu!.Items));
        Assert.Equal("ピン留め", item.Header);
        item.RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(MenuItem.ClickEvent));
        for (var round = 0; round < 100 && server.Patch is null; round++) { Avalonia.Threading.Dispatcher.UIThread.RunJobs(); await Task.Delay(20); }
        Assert.Equal("/api/bots/new {\"pinned\":true}", server.Patch);
        var pinned = new ConversationRow(workspace, workspace.Entries.Single(entry => entry.Target.Id == "first"), _ => { });
        Assert.Equal("ピン留めを外す", Assert.IsType<MenuItem>(Assert.Single(pinned.ContextMenu!.Items)).Header);
    });
}
