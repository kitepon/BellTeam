using System.Net;
using System.Net.Http;
using System.Text.Json;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// The wording and rules of the Mac conversation (MessageRow, queueStrip, stopBot, targetPicker) that Windows reproduces.
public sealed class ConversationParityTests
{
    private static TimelineMessage Read(string fields, string direction = "outgoing") => JsonSerializer.Deserialize<TimelineMessage>($$"""{"id":"m1","at":"2026-10-13T01:00:00Z","direction":"{{direction}}",{{fields}}}""", BellApi.Json)!;

    [Theory]
    [InlineData("submitting", "受付確認中")]
    [InlineData("accepted", "受付済み・反映待ち")]
    [InlineData("queued", "送信待ち")]
    [InlineData("running", "処理中")]
    [InlineData("stopped", "中断")]
    [InlineData("delivered", "配達済み")]
    [InlineData("failed", "配達失敗")]
    [InlineData("something-new", "")]
    public void EveryMacDeliveryStateHasItsWording(string state, string expected)
        => Assert.Equal(expected, Timeline.DeliveryLabel(Read($"\"delivery\":\"{state}\"")));

    [Fact]
    public void IncomingMessagesShowNoDeliveryState() => Assert.Equal("", Timeline.DeliveryLabel(Read("\"delivery\":\"delivered\"", "incoming")));

    [Fact]
    public void TimeLineShowsTheClockTodayYesterdayThenTheDate()
    {
        var now = new DateTimeOffset(2026, 11, 8, 12, 0, 0, TimeSpan.Zero).ToLocalTime();
        var today = new DateTimeOffset(now.Year, now.Month, now.Day, 9, 5, 0, now.Offset);
        Assert.Equal("9:05", Timeline.ShortTime(today, now));
        Assert.Equal("昨日", Timeline.ShortTime(today.AddDays(-1), now));
        Assert.Equal($"{today.AddDays(-9).Month}月{today.AddDays(-9).Day}日", Timeline.ShortTime(today.AddDays(-9), now));
        Assert.Equal("11月8日(日) 9:05", Timeline.LongTime(new DateTimeOffset(new DateTime(2026, 11, 8, 9, 5, 0, DateTimeKind.Local))));
    }

    [Fact]
    public void QueueLinesAndStopRowsFollowTheMacStrip()
    {
        var run = new QueueItem { Id = "1", BotId = "a", BotName = "ユキ", Status = "running" };
        var wait = run with { Id = "2", Status = "queued" };
        var other = run with { Id = "3", BotId = "b", BotName = null, Status = "queued" };
        var outsider = run with { Id = "4", BotId = "z", BotName = "外" };
        var steered = run with { Id = "5", Status = "queued", Steered = true };
        Assert.Equal("ユキ · 処理中", run.Line("部屋")); Assert.Equal("ユキ · Mulling…", (run with { WorkingWord = "Mulling" }).Line("部屋")); Assert.Equal("ユキ · 送信待ち", (wait with { WorkingWord = "Mulling" }).Line("部屋")); Assert.Equal("ユキ · 送信待ち", wait.Line("部屋")); Assert.Equal("部屋 · 送信待ち", other.Line("部屋"));
        var display = QueueItem.DisplayItems([run, wait, other, outsider, steered]);
        Assert.Equal(["1", "2", "3", "4"], display.Select(item => item.Id)); // a steered delivery joins the running turn's row
        string[] members = ["a", "b"];
        Assert.Equal(["1", "3"], display.Where(item => QueueItem.IsStopRow(item, display, true, members)).Select(item => item.Id)); // first active row of each member, never an outsider
        Assert.All(display, item => Assert.False(QueueItem.IsStopRow(item, display, false, members)));
    }

    [Fact]
    public void StopResultsHaveTheMacWording()
    {
        Assert.Equal(BotStopOutcome.Sent, Stop("""{"botId":"a","status":"stop_sent"}""").Outcome(202, "a"));
        Assert.Equal(BotStopOutcome.Confirmed, Stop("""{"botId":"a","status":"interrupted","sessionPreserved":true}""").Outcome(200, "a"));
        Assert.Null(Stop("""{"botId":"a","status":"interrupted","sessionPreserved":false}""").Outcome(200, "a"));
        Assert.Null(Stop("""{"botId":"a","status":"stop_sent"}""").Outcome(200, "a"));
        Assert.Null(Stop("""{"botId":"b","status":"stop_sent"}""").Outcome(202, "a"));
        Assert.Equal("停止操作を送りました。会話は続けられます。", StopNotice.FromOutcome(BotStopOutcome.Sent, "ユキ").Message);
        Assert.Equal("ユキは今、処理を実行していません。同じ会話で新しい依頼を続けられます。", StopNotice.FromOutcome(BotStopOutcome.Confirmed, "ユキ").Message);
        Assert.False(StopNotice.Sent.IsError);
        Assert.Equal("停止操作の結果を確認できませんでした。状況を確認してから操作してください。", StopNotice.FromFailure(new HttpRequestException("down")).Message);
        Assert.Equal(StopNotice.Unconfirmed, StopNotice.FromFailure(new OperationCanceledException()));
        Assert.Equal(StopNotice.Unconfirmed, StopNotice.FromFailure(new BellApiException("BellTeam: HTTP 500", HttpStatusCode.InternalServerError)));
        var refused = StopNotice.FromFailure(new BellApiException("BellTeam: 対象がありません", HttpStatusCode.NotFound));
        Assert.Equal(("BellTeam: 対象がありません", true), (refused.Message, refused.IsError));
        static BotStopResponse Stop(string json) => JsonSerializer.Deserialize<BotStopResponse>(json, BellApi.Json)!;
    }

    [Fact]
    public void ReplyTargetLabelNamesAutoOneOrMany()
    {
        Assert.Equal("デフォルト（統括）", ReplyTarget.Label("default", [], null));
        Assert.Equal("デフォルト: ベル", ReplyTarget.Label("default", [], "ベル"));
        Assert.Equal("自動判定", ReplyTarget.Label("auto", [], "ベル"));
        Assert.Equal("全員", ReplyTarget.Label("all", [], "ベル"));
        Assert.Equal("送信先: ユキ", ReplyTarget.Label("auto", ["ユキ"], "ベル"));
        Assert.Equal("送信先: 2人", ReplyTarget.Label("default", ["ユキ", "ナギ"], null));
    }

    [Fact]
    public void RoomRowsNameTheirMemberAndRoomSettingsCarryTheDefaultRecipient()
    {
        var row = JsonSerializer.Deserialize<TimelineMessage>("""{"id":"bot-a:m1","at":"2026-12-04T01:00:00Z","direction":"incoming","botId":"bot-a","bot":{"id":"bot-a","name":"ユキ"}}""", BellApi.Json)!;
        Assert.Equal(("bot-a", "ユキ"), (row.RoomMember!.Id, row.RoomMember.Title));
        var room = JsonSerializer.Deserialize<Room>("""{"id":"r","name":"部屋","memberIds":["bot-a","bot-b"],"defaultBotId":"bot-b"}""", BellApi.Json)!;
        var before = RoomSettings.From(room);
        Assert.Equal("bot-b", before.DefaultBotId);
        Assert.Equal(("bot-a", 1), (before with { DefaultBotId = "bot-a" }).ChangesFrom(before) is { } changes ? ((string)changes["defaultBotId"]!, changes.Count) : default);
    }

    [Fact]
    public async Task RoomSendCarriesTheChosenModeAndMembers()
    {
        var posts = new List<string>();
        using var workspace = RoomWorkspace("{}", ApiTests.EmptyQueue, request => { if (request.Method != HttpMethod.Post) return null; posts.Add(request.Content!.ReadAsStringAsync().Result); return StubHandler.Json("""{"id":"m-sent"}"""); });
        await workspace.ConnectAsync("http://localhost", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(item => item.Target.IsRoom));
        Assert.Equal("デフォルト: ベル 開発", workspace.ReplyTargetLabel);
        foreach (var mode in new[] { "default", "auto", "all" }) { workspace.SetSendMode(mode); workspace.DraftText = "よろしく"; await workspace.SendAsync(); }
        workspace.ToggleReplyMember(workspace.ReplyMembers[0]); Assert.Equal("送信先: ベル 開発", workspace.ReplyTargetLabel);
        workspace.DraftText = "お願い"; await workspace.SendAsync();
        Assert.Equal(new[] { "default", "auto", "all", "member" }, posts.Select(post => JsonDocument.Parse(post).RootElement.GetProperty("mode").GetString()));
        Assert.Equal("bot-bell", JsonDocument.Parse(posts[3]).RootElement.GetProperty("targets")[0].GetString());
        workspace.SetSendMode("all"); Assert.Equal("全員", workspace.ReplyTargetLabel); Assert.False(workspace.ReplyMembers[0].Selected);
    }

    private static Workspace RoomWorkspace(string settings, string queue, Func<HttpRequestMessage, HttpResponseMessage?> custom)
        => new(origin => new BellApi(origin, new StubHandler((request, _) => Task.FromResult(custom(request) ?? StubHandler.Json(request.RequestUri!.AbsolutePath switch
        {
            "/api/session" => "{\"authenticated\":true,\"authMode\":\"local\"}", "/api/bots" => ApiTests.Bots, "/api/owner" => ApiTests.Owner, "/api/queue" => queue,
            "/api/rooms" => ApiTests.Rooms, "/api/settings" => settings, _ => ApiTests.Page
        })))));

    [Fact]
    public async Task StopRowsAndOneStopRequestWithoutResend()
    {
        var stops = 0; var status = HttpStatusCode.Accepted; var body = """{"botId":"bot-bell","status":"stop_sent"}""";
        const string queue = """{"items":[{"id":"q1","botId":"bot-bell","botName":"ベル","status":"running","context":"room","contextId":"room-work"},{"id":"q2","botId":"bot-bell","botName":"ベル","status":"queued","context":"room","contextId":"room-work"}]}""";
        using var workspace = RoomWorkspace("{}", queue, request =>
        {
            if (request.Method != HttpMethod.Post || request.RequestUri!.AbsolutePath != "/api/bots/bot-bell/stop") return null;
            stops++; return StubHandler.Json(body, status);
        });
        await workspace.ConnectAsync("http://localhost", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(item => item.Target.IsRoom));
        Assert.Equal(["ベル · 処理中", "ベル · 送信待ち"], workspace.ActivityRows.Select(row => row.Text));
        Assert.Equal(["bot-bell", null], workspace.ActivityRows.Select(row => row.StopBotId));
        Assert.False(workspace.CurrentBotCanStop); // the single-member stop button belongs to a direct conversation
        await workspace.StopAsync("bot-bell", "ベル");
        Assert.Equal((StopNotice.Sent, 1), (workspace.StopResult, stops)); Assert.True(workspace.StopEnabled);
        status = HttpStatusCode.OK; body = """{"botId":"bot-bell","status":"interrupted","sessionPreserved":true}""";
        await workspace.StopAsync("bot-bell", "ベル");
        Assert.Equal(("ベルは今、処理を実行していません。同じ会話で新しい依頼を続けられます。", 2), (workspace.StopResult!.Message, stops));
        status = HttpStatusCode.InternalServerError; body = "{}";
        await workspace.StopAsync("bot-bell", "ベル");
        Assert.Equal((StopNotice.Unconfirmed, 3), (workspace.StopResult, stops)); // reported once, never resent
        await workspace.SelectAsync(workspace.Entries.Single(item => !item.Target.IsRoom));
        Assert.True(workspace.CurrentBotCanStop); Assert.Null(workspace.StopResult);
    }
}
