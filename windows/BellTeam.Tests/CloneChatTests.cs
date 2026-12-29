using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// conversation/clone-chat.md: the 1-on-1 tabs (log filter + send target), the speaker header and the room picker.
public sealed class CloneChatTests
{
    private static string Bots(string clones) => $$"""{"bots":[{"id":"bot-bell","name":"ベル","displayName":"ベル（窓口）"{{clones}}}]}""";
    private const string Two = ""","clones":[{"cloneId":"aaaaaaaaaaaa","number":1},{"cloneId":"bbbbbbbbbbbb","number":2}]""";

    [Fact]
    public void RowsReadCloneSeatsAndOnlyTheOwnSideCounts()
    {
        var row = System.Text.Json.JsonSerializer.Deserialize<TimelineMessage>("""{"id":"1","at":"2026-12-29T00:00:00Z","kind":"message","direction":"incoming","from_seat":{"kind":"clone","clone_id":"aaaaaaaaaaaa","number":2},"sender":{"id":"bot-bell","name":"ベル（分身2）"}}""", BellApi.Json)!;
        Assert.Equal(new MessageSeat("clone", "aaaaaaaaaaaa", 2), row.FromSeat);
        Assert.True(CloneChat.HasOwnCloneSeat(row));
        Assert.Equal("ベル（分身2）", CloneChat.Speaker(row, "ベル"));
        Assert.False(CloneChat.HasOwnCloneSeat(row with { Kind = "peer", Direction = "received" }));
        Assert.True(CloneChat.HasOwnCloneSeat(row with { Kind = "peer", Direction = "sent" }));
        Assert.Equal("ベル", CloneChat.Speaker(row with { FromSeat = null, Sender = null }, "ベル"));
        Assert.Null(CloneChat.Speaker(row with { FromSeat = null, Direction = "outgoing", Sender = null }, "ベル"));
    }

    [Fact]
    public async Task ATabFiltersTheLogAndSetsTheSendTargetUntilItsCloneFolds()
    {
        var bots = Bots(Two);
        var reads = new List<string>(); var posts = new List<string>();
        using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler(async (request, token) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (request.Method == System.Net.Http.HttpMethod.Post && path == "/api/bots/bot-bell/messages") { posts.Add(await request.Content!.ReadAsStringAsync(token)); return StubHandler.Json("""{"delivery_id":"d1"}"""); }
            if (path == "/api/bots/bot-bell/messages") reads.Add(request.RequestUri.Query);
            return StubHandler.Json(path switch { "/api/session" => "{\"authenticated\":true,\"authMode\":\"local\"}", "/api/bots" => bots, "/api/owner" => ApiTests.Owner, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, _ => ApiTests.Page });
        })));
        await workspace.ConnectAsync("http://localhost", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(item => !item.Target.IsRoom));
        Assert.Equal(["すべて", "本体", "分身1", "分身2"], workspace.SeatTabs.Select(tab => tab.Label));
        Assert.DoesNotContain("seat=", reads[^1]);
        Assert.Equal("送信先: 本体", workspace.SendTargetLabel);
        Assert.True(workspace.ShowSpeakers);

        await workspace.SelectSeatAsync("bbbbbbbbbbbb");
        Assert.EndsWith("&seat=bbbbbbbbbbbb", reads[^1]);
        Assert.Equal("送信先: 分身2", workspace.SendTargetLabel);
        workspace.DraftText = "分身へ"; await workspace.SendAsync();
        Assert.Contains("\"clone_id\":\"bbbbbbbbbbbb\"", posts[^1]);

        await workspace.SelectSeatAsync(CloneChat.Main);
        Assert.EndsWith("&seat=main", reads[^1]);
        Assert.DoesNotContain(workspace.Messages, item => item.Message.ToSeat is not null);
        workspace.DraftText = "本体へ"; await workspace.SendAsync();
        Assert.DoesNotContain("clone_id", posts[^1]);

        await workspace.SelectSeatAsync("bbbbbbbbbbbb");
        bots = Bots(""); await workspace.RefreshAsync();
        Assert.Null(workspace.Seat);
        Assert.Empty(workspace.SeatTabs);
        Assert.DoesNotContain("seat=", reads[^1]);
    }

    [Fact]
    public async Task ARoomListsEachMembersClonesAndDropsAFoldedOne()
    {
        var bots = Bots(Two);
        using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler((request, _) => Task.FromResult(StubHandler.Json(request.RequestUri!.AbsolutePath switch
        {
            "/api/session" => "{\"authenticated\":true,\"authMode\":\"local\"}",
            "/api/bots" => bots, "/api/owner" => ApiTests.Owner, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, _ => ApiTests.Page
        })))));
        await workspace.ConnectAsync("http://localhost", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(item => item.Target.IsRoom));
        Assert.Equal(["bot-bell", "bot-bell#aaaaaaaaaaaa", "bot-bell#bbbbbbbbbbbb"], workspace.ReplyMembers.Select(member => member.Id));
        Assert.Equal("ベル（分身2）", workspace.ReplyMembers[2].Name);
        workspace.ToggleReplyMember(workspace.ReplyMembers[2]);
        bots = Bots(""","clones":[{"cloneId":"bbbbbbbbbbbb","number":2}]"""); await workspace.RefreshAsync();
        Assert.Equal(["bot-bell", "bot-bell#bbbbbbbbbbbb"], workspace.ReplyMembers.Select(member => member.Id));
        Assert.True(workspace.ReplyMembers[1].Selected);
    }
}
