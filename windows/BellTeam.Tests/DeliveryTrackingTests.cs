using System.Text.Json;
using System.IO;
using System.Windows.Controls;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class DeliveryTrackingTests
{
    private const string Tracking = """{"schema":"bellteam.delivery-tracking.v1","admission":"accepted","completion":"unknown"}""";
    private static TimelineMessage Read(string fields) => JsonSerializer.Deserialize<TimelineMessage>($$"""{"id":"m1","at":"2026-10-13T01:00:00Z","direction":"outgoing",{{fields}}}""", BellApi.Json)!;

    [Fact]
    public void ReadsTheActualWriterHttpFixture()
    {
        using var fixture = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "delivery-tracking-wire.json")));
        var direct = fixture.RootElement.GetProperty("direct").Deserialize<MessagePage>(BellApi.Json)!;
        Assert.Equal("d1", direct.Items[0].Id);
        Assert.Equal("受付済み・完了未確認", Timeline.DeliveryLabel(direct.Items[0]));
        Assert.Equal("d2", direct.Items[1].Id);
        Assert.Equal("received", direct.Items[1].Direction);
        Assert.Equal("", Timeline.DeliveryLabel(direct.Items[1]));
    }

    [Theory]
    [InlineData("null")]
    [InlineData("false")]
    [InlineData("[]")]
    [InlineData("{\"schema\":\"other\",\"admission\":\"accepted\",\"completion\":\"unknown\"}")]
    [InlineData("{\"schema\":\"bellteam.delivery-tracking.v1\",\"admission\":\"accepted\",\"completion\":42}")]
    public void InvalidTrackingKeepsExistingDirectStatus(string tracking)
    {
        Assert.Equal("配達失敗", Timeline.DeliveryLabel(Read($"\"delivery\":\"failed\",\"deliveryTracking\":{tracking}")));
    }

    [Fact]
    public void DirectStatusRequiresFailedAndKnownTupleAndUpdatesWithHistory()
    {
        var old = Read("\"delivery\":\"failed\"");
        var updated = Read($"\"delivery\":\"failed\",\"deliveryTracking\":{Tracking}");
        Assert.Equal("配達失敗", Timeline.DeliveryLabel(old));
        Assert.Equal("受付済み・完了未確認", Timeline.DeliveryLabel(Timeline.Merge([old], [updated])[0]));
        Assert.Equal("配達済み", Timeline.DeliveryLabel(Read($"\"delivery\":\"delivered\",\"deliveryTracking\":{Tracking}")));
        Assert.Equal("配達済み", Timeline.DeliveryLabel(Timeline.Merge([updated], [Read("\"delivery\":\"delivered\"")])[0]));
    }

    [Fact]
    public void MessageCardShowsTheDecodedDirectStatus()
    {
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try
            {
                using var workspace = new Workspace();
                var card = new MessageCard { Workspace = workspace, Message = Read($"\"delivery\":\"failed\",\"deliveryTracking\":{Tracking}") };
                Assert.Contains(LogicalTree.Find<TextBlock>(card.Content), text => text.Text.EndsWith(" · 受付済み・完了未確認"));
            }
            catch (Exception error) { failure = error; }
            finally { System.Windows.Threading.Dispatcher.CurrentDispatcher.InvokeShutdown(); }
        });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join();
        if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
    }
}
