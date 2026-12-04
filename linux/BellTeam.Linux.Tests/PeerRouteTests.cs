using System.Text.Json;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// Owner 2026-12-04: a Bot-to-Bot row reads "<sender> → <recipient>" in a room (the row's bot) and in a direct chat (the open member), by the row's direction.
public sealed class PeerRouteTests
{
    private sealed class NoServer : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) => Task.FromResult(new HttpResponseMessage(System.Net.HttpStatusCode.NotFound));
    }

    private static string Row(string direction, bool withBot, string? summary = null) => "{\"id\":\"p1\",\"kind\":\"peer\",\"direction\":\"" + direction + "\",\"at\":\"2026-12-04T08:00:00Z\",\"peer\":\"b2\",\"peerName\":\"アニス\",\"message\":\"確認お願いします\"" + (summary is null ? "" : ",\"requestSummary\":\"" + summary + "\"") + (withBot ? ",\"bot\":{\"id\":\"b1\",\"name\":\"トロニー\"}" : "") + "}";

    [Theory]
    [InlineData("sent", "トロニー → アニス")]
    [InlineData("received", "アニス → トロニー")]
    public Task TheRowNamesWhoSentToWhom(string direction, string expected) => Ui.Run(async () =>
    {
        using var model = new LinuxWorkspace(origin => new BellApi(origin, new NoServer()));
        var card = new MessageCard(new MessageItem(JsonSerializer.Deserialize<TimelineMessage>(Row(direction, true), BellApi.Json)!), model);
        var host = new Window { Content = card, Width = 420, Height = 120 }; host.Show();
        Dispatcher.UIThread.RunJobs();
        Assert.Contains(card.GetVisualDescendants().OfType<TextBlock>(), block => block.Text == expected);
        await Task.CompletedTask;
    });

    [Theory]
    [InlineData("デプロイの確認をお願いします", true)]
    [InlineData(null, false)]
    public Task TheRequestSummaryShowsUnderTheLabelOnlyWhenTheRowHasOne(string? summary, bool shown) => Ui.Run(async () =>
    {
        using var model = new LinuxWorkspace(origin => new BellApi(origin, new NoServer()));
        var card = new MessageCard(new MessageItem(JsonSerializer.Deserialize<TimelineMessage>(Row("sent", true, summary), BellApi.Json)!), model);
        var host = new Window { Content = card, Width = 420, Height = 140 }; host.Show();
        Dispatcher.UIThread.RunJobs();
        Assert.Equal(shown, card.GetVisualDescendants().OfType<TextBlock>().Any(block => block.Text == summary && block.IsVisible));
    });

    [Fact]
    public Task ThePeerChipHasNoLeadingIcon() => Ui.Run(async () =>
    {
        using var model = new LinuxWorkspace(origin => new BellApi(origin, new NoServer()));
        var card = new MessageCard(new MessageItem(JsonSerializer.Deserialize<TimelineMessage>(Row("sent", true), BellApi.Json)!), model);
        var host = new Window { Content = card, Width = 420, Height = 120 }; host.Show();
        Dispatcher.UIThread.RunJobs();
        var chip = card.GetVisualDescendants().OfType<StackPanel>().First(panel => panel.Children.OfType<TextBlock>().Any(block => block.Text == "トロニー → アニス"));
        Assert.IsType<TextBlock>(chip.Children[0]);
    });

    [Theory]
    [InlineData("{\"id\":\"a\",\"at\":\"2026-12-04T00:00:00Z\",\"sender\":{\"id\":\"b2\",\"name\":\"S\"},\"bot\":{\"id\":\"b1\",\"name\":\"B\"}}", "b2")]
    [InlineData("{\"id\":\"a\",\"at\":\"2026-12-04T00:00:00Z\",\"bot\":{\"id\":\"b1\",\"name\":\"B\"}}", "b1")]
    [InlineData("{\"id\":\"a\",\"at\":\"2026-12-04T00:00:00Z\",\"sender\":{\"id\":\"user\"},\"bot\":{\"id\":\"b1\",\"name\":\"B\"}}", "b1")]
    public void ARoomRowsHeaderComesFromTheSenderElseTheBot(string json, string expected) => Assert.Equal(expected, JsonSerializer.Deserialize<TimelineMessage>(json, BellApi.Json)!.HeaderMember!.Id);
}
