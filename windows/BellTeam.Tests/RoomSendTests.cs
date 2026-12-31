using System.Globalization;
using System.Text.Json;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

public class RoomSendTests
{
    private static TimelineMessage Row(string delivery, string deliveries) => new()
    {
        Id = "a:1", At = DateTimeOffset.UnixEpoch, Direction = "outgoing", Delivery = delivery,
        Deliveries = JsonDocument.Parse(deliveries).RootElement.Clone()
    };

    private static void In(string culture, Action body)
    {
        var before = CultureInfo.CurrentUICulture;
        try { CultureInfo.CurrentUICulture = CultureInfo.GetCultureInfo(culture); body(); }
        finally { CultureInfo.CurrentUICulture = before; }
    }

    private const string Five = """
        [{"name":"A","delivery":"delivered"},
         {"name":"B","delivery":"failed","to_seat":{"kind":"clone","clone_id":"0123456789ab","number":2}},
         {"name":"C","delivery":"unknown"},
         {"name":"D","delivery":"failed","deliveryTracking":{"schema":"bellteam.delivery-tracking.v1","admission":"accepted","completion":"unknown"}},
         {"name":"E","delivery":"stopped"}]
        """;

    [Fact]
    public void AFoldedRowNamesEveryGroupAndHidesTheOverallStatus()
    {
        In("ja", () =>
        {
            var view = Timeline.RoomSend(Row("failed", Five))!;
            var clone = CloneChat.Name("B", 2);
            Assert.Equal($"A、{clone}ほか3人宛て", view.Recipients);
            Assert.Equal([new($"届かなかった相手：{clone}", true), new("届いたか確認できない相手：C", false), new("完了を確認できない相手：D", false), new RoomSendLine("中断した相手：E", false)], view.Lines);
            Assert.Equal("", Timeline.DeliveryLabel(Row("failed", Five)));
        });
        In("en", () => Assert.Equal("To A, B, C", Timeline.RoomSend(Row("delivered", """[{"name":"A"},{"name":"B"},{"name":"C"}]"""))!.Recipients));
    }

    [Fact]
    public void ARowWithNothingMissedKeepsItsStatusAndOneRecipientIsDrawnAsBefore()
    {
        var all = Row("delivered", """[{"name":"A","delivery":"delivered"},{"name":"B","delivery":"delivered"}]""");
        Assert.Empty(Timeline.RoomSend(all)!.Lines);
        Assert.Equal(Timeline.StatusText("delivered"), Timeline.DeliveryLabel(all));
        Assert.Null(Timeline.RoomSend(Row("failed", """[{"name":"A","delivery":"failed"}]""")));
    }
}
