using System.Net;
using System.Text;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Headless;
using Avalonia.Input;
using Avalonia.Input.Raw;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class RoomAvatarNavigationTests
{
    [Fact]
    public Task OnlyTheKnownSendersAvatarOpensADirectConversation() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server()));
        await workspace.ConnectAsync("http://localhost:8788", listen: false);
        var room = workspace.Entries.Single(entry => entry.Target.IsRoom);
        var window = new MainWindow(workspace, persistPlacement: false);
        window.Show();
        try
        {
            await workspace.SelectAsync(room);
            Assert.Equal(2, workspace.Messages.Count);
            window.UpdateLayout();
            var avatars = window.GetVisualDescendants().OfType<Button>()
                .Where(button => AutomationProperties.GetAutomationId(button) == "room-member-avatar").ToArray();
            Assert.Equal(2, avatars.Length);
            var unknown = Assert.Single(avatars, button => AutomationProperties.GetName(button) == "Former member");
            var sender = Assert.Single(avatars, button => AutomationProperties.GetName(button) == "Sender Android");
            Assert.False(unknown.IsEnabled);
            Assert.True(sender.IsEnabled);
            Assert.Equal(StandardCursorType.Hand.ToString(), sender.Cursor?.ToString());

            var names = window.GetVisualDescendants().OfType<TextBlock>().Select(text => text.Text).ToArray();
            Assert.Contains("Sender（Android）", names);
            Assert.Contains("Former member", names);
            Click(window, unknown, MouseButton.Left);
            Click(window, sender, MouseButton.Right);
            Assert.Equal(room.Target, workspace.Selected?.Target);
            Click(window, sender, MouseButton.Left);
            Assert.Equal(new ChatTarget("b2", false), workspace.Selected?.Target);
            Assert.Equal("Sender's direct message", Assert.Single(workspace.Messages).Message.Message);
        }
        finally { window.Close(); }
    });

    private static void Click(Window window, Control control, MouseButton button)
    {
        window.UpdateLayout();
        var position = control.TranslatePoint(new Point(control.Bounds.Width / 2, control.Bounds.Height / 2), window);
        Assert.NotNull(position);
        window.MouseDown(position.Value, button, RawInputModifiers.None);
        window.MouseUp(position.Value, button, RawInputModifiers.None);
    }

    private sealed class Server : HttpMessageHandler
    {
        private readonly HttpMessageInvoker fallback = new(new FakeServer());

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var body = request.RequestUri!.AbsolutePath switch
            {
                "/api/bots" => """{"bots":[{"id":"b1","name":"Recipient","displayName":"Recipient","online":true},{"id":"b2","name":"Sender","displayName":"Sender Android","online":true,"position":" Android "}]}""",
                "/api/rooms" => """{"rooms":[{"id":"r1","name":"Room","memberIds":["b1","b2"]}]}""",
                "/api/rooms/r1/messages" => """
                    {"items":[
                      {"id":"m1","direction":"incoming","at":"2026-11-12T00:00:00Z","message":"From the sender","bot":{"id":"b1","name":"Recipient"},"sender":{"id":"b2","name":"Sender"}},
                      {"id":"m2","direction":"incoming","at":"2026-11-12T00:01:00Z","message":"From a former member","bot":{"id":"b1","name":"Recipient"},"sender":{"id":"former","name":"Former member"}}
                    ],"has_more":false}
                    """,
                "/api/bots/b2/messages" => """
                    {"items":[{"id":"dm","direction":"incoming","at":"2026-11-12T00:00:00Z","message":"Sender's direct message"}],"has_more":false}
                    """,
                _ => null
            };
            return body is null ? fallback.SendAsync(request, token) : Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) fallback.Dispose();
            base.Dispose(disposing);
        }
    }
}
