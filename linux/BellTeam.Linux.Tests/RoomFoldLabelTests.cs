using System.Net;
using System.Text;
using BellTeam.Core;

namespace BellTeam.Linux;

// Owner 2026-12-04: a room draws a member's running tool group with the same label rule as that member's direct chat (the newest command), whatever other members said after it.
public sealed class RoomFoldLabelTests
{
    private sealed class Server(bool mixed = false) : HttpMessageHandler
    {
        private static string Tool(string id, string bot, string input) => "{\"id\":\"" + id + "\",\"kind\":\"machine_event\",\"direction\":\"incoming\",\"at\":\"2026-12-04T09:00:0" + id.Last() + "Z\",\"message\":\"" + input + "\",\"bot\":{\"id\":\"" + bot + "\",\"name\":\"" + bot + "\"},\"machine_event\":{\"view\":\"tool_use\",\"display\":\"fold\",\"fold_group\":\"tools\",\"fold_count\":1,\"tool\":{\"name\":\"Bash\",\"input\":\"" + input + "\"}}}";
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.PathAndQuery;
            var body = path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit&profile=omit" => """{"bots":[{"id":"b1","name":"ベル","displayName":"ベル","online":true},{"id":"b2","name":"ミカ","displayName":"ミカ","online":true}]}""",
                "/api/rooms?avatar=omit" => """{"rooms":[{"id":"r1","name":"部屋","memberIds":["b1","b2"]}]}""",
                "/api/queue" => "{\"items\":[{\"id\":\"q1\",\"botId\":\"" + (mixed ? "b2" : "b1") + "\",\"status\":\"running\",\"context\":\"room\",\"contextId\":\"r1\"}]}",
                "/api/owner?avatar=omit" => """{"owner":{"name":"利用者"}}""",
                var p when p.StartsWith("/api/rooms/r1/messages") => "{\"items\":[" + Tool("m1", "b1", "ls") + "," + Tool("m2", mixed ? "b2" : "b1", "git status") + (mixed ? "" : ",{\"id\":\"m3\",\"kind\":\"message\",\"direction\":\"incoming\",\"at\":\"2026-12-04T09:00:09Z\",\"message\":\"こんにちは\",\"bot\":{\"id\":\"b2\",\"name\":\"ミカ\"}}") + "],\"has_more\":false}",
                _ => null
            };
            return Task.FromResult(body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    [Fact]
    public Task AMembersRunningToolGroupShowsItsNewestCommandEvenAfterAnotherMemberSpoke() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server()));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(entry => entry.Target.IsRoom));
        var shown = Timeline.VisibleMachine(workspace.Messages.Select(item => item.Message));
        var group = shown.First(row => row.MachineEvent is { IsFolded: true });
        Assert.True(workspace.IsLiveToolRun(group));
        Assert.Equal("git status", Timeline.FoldLabel([group, .. group.MachineEvent!.Folded], true));
    });
    [Fact]
    public Task AMixedMemberRunIsOneLineLiveByItsNewestMemberAndNamesTheMember() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server(mixed: true)));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(entry => entry.Target.IsRoom));
        var shown = Timeline.VisibleMachine(workspace.Messages.Select(item => item.Message));
        var run = Assert.Single(shown);
        var members = new[] { run }.Concat(run.MachineEvent!.Folded).ToArray();
        Assert.Equal(2, members.Length);
        Assert.True(workspace.IsLiveToolRun(run));
        Assert.Equal("b2: git status", Timeline.FoldLabel(members, true));
        Assert.Equal("tools ×2", Timeline.FoldLabel(members));
        Assert.Equal("b1: ", Timeline.MemberPrefix(members, members[0]));
    });
}
