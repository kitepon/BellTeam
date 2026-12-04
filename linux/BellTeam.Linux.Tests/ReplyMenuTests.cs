using System.Net;
using System.Text;
using Avalonia.Controls;
using Avalonia.Interactivity;
using BellTeam.Core;

namespace BellTeam.Linux;

// Owner 2026-12-04: in the room recipient menu a member item keeps the menu open (several can be ticked in a row); デフォルト / 自動判定 / 全員 close it.
public sealed class ReplyMenuTests
{
    private sealed class Server : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.RequestUri!.PathAndQuery switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit" => """{"bots":[{"id":"b1","name":"A","displayName":"A","online":true},{"id":"b2","name":"B","displayName":"B","online":true}]}""",
                "/api/rooms?avatar=omit" => """{"rooms":[{"id":"r1","name":"R","memberIds":["b1","b2"]}]}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => """{"owner":{"name":"me"}}""",
                var p when p.StartsWith("/api/rooms/r1/messages") => """{"items":[],"has_more":false}""",
                _ => null
            };
            return Task.FromResult(body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    [Fact]
    public Task MemberItemsStayOpenAndModeItemsClose() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server()));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(entry => entry.Target.IsRoom));
        var window = new MainWindow(workspace, persistPlacement: false) { AutoRetry = false };
        var items = window.BuildReplyMenu().Items.OfType<MenuItem>().ToArray();
        Assert.Equal(5, items.Length);
        Assert.All(items.Take(3), item => Assert.False(item.StaysOpenOnClick));
        Assert.All(items.Skip(3), item => Assert.True(item.StaysOpenOnClick));
        items[3].RaiseEvent(new RoutedEventArgs(MenuItem.ClickEvent)); items[4].RaiseEvent(new RoutedEventArgs(MenuItem.ClickEvent));
        Assert.True(items[3].IsChecked); Assert.True(items[4].IsChecked);
    });
}
