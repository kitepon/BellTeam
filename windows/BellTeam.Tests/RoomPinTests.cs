using System.Net.Http;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class RoomPinTests
{
    private static string Room(string id, string members, string extra) =>
        "{\"id\":\"" + id + "\",\"name\":\"" + id + "\",\"memberIds\":[" + members + "]" + extra + "}";

    // rooms.md "部屋のピン留めと稼働状態": pinned rooms first by pinnedAt then id, the lamp from the live roster, an older server has neither.
    [Fact]
    public async Task RoomsSortPinnedFirstLightFromTheRosterAndPinWithOnePatch()
    {
        var patches = new List<string>();
        using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler(async (request, _) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (request.Method == HttpMethod.Patch) { patches.Add(path + " " + await request.Content!.ReadAsStringAsync()); return StubHandler.Json("""{"room":{"id":"old","name":"old","memberIds":[],"pinned":true,"pinnedAt":null}}"""); }
            return StubHandler.Json(path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/bots" => """{"bots":[{"id":"busy","name":"busy","displayName":"busy","harness":"codex","online":false,"currentWork":{"state":"working"}},{"id":"up","name":"up","displayName":"up","harness":"codex","online":true}]}""",
                "/api/rooms" => "{\"rooms\":[" + string.Join(",", Room("old", "\"up\"", ""), Room("later", "\"busy\",\"up\"", ",\"pinned\":true,\"pinnedAt\":\"2026-11-21T02:00:00Z\""),
                    Room("first", "", ",\"pinned\":true,\"pinnedAt\":\"2026-11-21T01:00:00Z\",\"online\":true,\"working\":true"), Room("broken", "", ",\"pinned\":true,\"pinnedAt\":\"not a date\"")) + "]}",
                "/api/owner" => ApiTests.Owner, "/api/queue" => ApiTests.EmptyQueue, _ => ApiTests.Page
            });
        })));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var rooms = workspace.Entries.Where(item => item.Target.IsRoom).ToArray();
        Assert.Equal(["first", "later", "broken", "old"], rooms.Select(item => item.Target.Id));
        // The roster wins over the list's own flags once it is held.
        Assert.Equal([PresenceTone.Offline, PresenceTone.Working, PresenceTone.Offline, PresenceTone.Online], rooms.Select(item => item.PresenceTone));
        Assert.Equal([true, true, true, false], rooms.Select(item => item.CanPin));
        Assert.Equal((true, true), rooms[0].Room!.Presence([]));

        await workspace.SetRoomPinnedAsync("old", true);
        Assert.Equal(["/api/rooms/old {\"pinned\":true}"], patches);
    }
}
