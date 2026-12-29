using System.Net;
using System.Text;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class WorkspacePanelTests
{
    // Answers the reads from FakeServer; the ticket request is kept and answered like the server does.
    private sealed class Tickets : HttpMessageHandler
    {
        public string? Body;
        private readonly HttpMessageInvoker inner = new(new FakeServer());
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            if (request.RequestUri!.PathAndQuery == "/api/rooms?avatar=omit") return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("""{"rooms":[{"id":"r1","name":"部屋","memberIds":["b1"]}]}""", Encoding.UTF8, "application/json") };
            if (request.RequestUri!.AbsolutePath != "/api/workspace/panel-ticket") return await inner.SendAsync(request, token);
            Body = await request.Content!.ReadAsStringAsync(token);
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("""{"ticket":"t1","openPath":"/api/workspace/panel/open?ticket=t1","hostClose":true}""", Encoding.UTF8, "application/json") };
        }
    }

    [Fact]
    public async Task AMemberConversationAndAClickedPathAskForTheTicketAndShowTheOpenAddress()
    {
        var server = new Tickets(); Uri? shown = null; WorkspacePanel.Show = address => shown = address;
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:8788/", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(item => !item.Target.IsRoom));
        await WorkspacePanel.OpenAsync(workspace, "/srv/bellteam/shared/a.md");
        Assert.Equal("http://localhost:8788/api/workspace/panel/open?ticket=t1", shown!.AbsoluteUri);
        Assert.Contains("\"botId\":\"b1\"", server.Body); Assert.Contains("\"path\":\"/srv/bellteam/shared/a.md\"", server.Body);
    }

    // workspace README "App frames": only a shell that embeds the panel asks for its ×, and only the panel itself may drop the app's header.
    [Fact]
    public async Task AnEmbeddingShellAsksForTheCloseButtonAndJudgesThePanelAndItsCloseAddress()
    {
        var server = new Tickets(); Uri? shown = null; WorkspacePanel.Show = address => shown = address; WorkspacePanel.HostsClose = true;
        try
        {
            using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
            await workspace.ConnectAsync("http://localhost:8788/", listen: false);
            await workspace.SelectAsync(workspace.Entries.Single(item => !item.Target.IsRoom));
            await WorkspacePanel.OpenAsync(workspace, null, browser: true);
            Assert.Equal("http://localhost:8788/api/workspace/panel/open?ticket=t1&close=1&tab=browser", shown!.AbsoluteUri);
        }
        finally { WorkspacePanel.HostsClose = false; }
        Assert.True(WorkspacePanel.IsPanel(new("http://localhost:8788/api/workspace/panel/?tab=browser&close=1"), shown));
        foreach (var other in new[] { "http://localhost:8788/api/workspace/panel/", "http://localhost:8788/cdn-cgi/access/login?close=1", "http://other:8788/api/workspace/panel/?close=1" })
            Assert.False(WorkspacePanel.IsPanel(new(other), shown));
        Assert.True(WorkspacePanel.IsClose(new("http://localhost:8788/api/workspace/panel/close"), shown));
        Assert.False(WorkspacePanel.IsClose(new("http://other:8788/api/workspace/panel/close"), shown));
    }

    [Fact]
    public async Task ARoomConversationSendsItsRoomIdAndNoBotId()
    {
        var server = new Tickets(); WorkspacePanel.Show = _ => { };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:8788/", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(item => item.Target.IsRoom));
        await WorkspacePanel.OpenAsync(workspace, null);
        Assert.Contains("\"roomId\":\"r1\"", server.Body); Assert.Contains("\"botId\":null", server.Body);
    }

    [Theory]
    [InlineData("see /srv/bellteam/bots now", "/srv/bellteam/bots")]
    [InlineData("file /srv/x/a.md.", "/srv/x/a.md")]
    [InlineData("/tmp alone", null)]
    [InlineData("edit docs/plan.md now", "docs/plan.md")]
    [InlineData("iOS/Mac only", null)]
    [InlineData("https://host/a/b tail", null)]
    public void AnAbsolutePathOfTwoSegmentsOrARelativeFileIsALink(string text, string? expected)
        => Assert.Equal(expected, PathLinks.Path.Match(text) is { Success: true } match ? match.Value : null);

    [Fact]
    public async Task AConversationLeftOpenReopensOnReturnAndClosingByHandForgetsIt()
    {
        var server = new Tickets(); var shown = 0; WorkspacePanel.Show = _ => shown++;
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:8788/", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(item => !item.Target.IsRoom));
        await WorkspacePanel.OpenAsync(workspace, null);
        var key = WorkspacePanel.ShownFor; Assert.Equal("b1", key); Assert.Equal(1, shown);
        WorkspacePanel.Closed(key, byUser: false);               // closed by switching conversations
        await WorkspacePanel.RestoreAsync(workspace); Assert.Equal(2, shown);
        WorkspacePanel.Closed(key, byUser: true);                // closed by hand
        await WorkspacePanel.RestoreAsync(workspace); Assert.Equal(2, shown);
    }
}
