using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// The member list icons blinked: a refreshed roster gave the tile a new entry and it cleared the loaded image before it read it again.
public sealed class AvatarTileTests
{
    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void ClickingARoomAvatarOpensTheDisplayedMembersDirectChat(bool hasSender)
    {
        RunSta(() =>
        {
            var requests = new List<string>();
            using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler((request, _) =>
            {
                var path = request.RequestUri!.AbsolutePath;
                requests.Add(path);
                return Task.FromResult(StubHandler.Json(path switch
                {
                    "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                    "/api/bots" => """{"bots":[{"id":"log-member","name":"Same name","displayName":"Same name"},{"id":"author","name":"Same name","displayName":"Same name"}]}""",
                    "/api/rooms" => """{"rooms":[{"id":"room","name":"Room","memberIds":["log-member","author"]}]}""",
                    "/api/owner" => ApiTests.Owner,
                    "/api/queue" => ApiTests.EmptyQueue,
                    _ => ApiTests.Page
                }));
            })));
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            Assert.True(workspace.Connected, workspace.ConnectionError);
            var room = workspace.Entries.Single(entry => entry.Target.IsRoom);
            Await(workspace.SelectAsync(room));

            var message = new TimelineMessage
            {
                Id = "message", At = DateTimeOffset.Now, Direction = "incoming", Message = "Selectable text",
                Bot = new Member { Id = "log-member" },
                Sender = hasSender ? new Member { Id = "author" } : null
            };
            MessageCard Card(TimelineMessage row) => new() { Workspace = workspace, Message = row };
            Button? ChatButton(MessageCard card) =>
                LogicalTree.Find<Button>(card.Content).SingleOrDefault(button => button.Width == 44);

            Assert.Equal(Visibility.Collapsed, ChatButton(Card(message with { Sender = new Member { Id = "room" } }))!.Visibility);
            Assert.Null(ChatButton(Card(message with { Sender = new Member { Id = "user" } })));

            var card = Card(message);
            var avatar = Assert.IsType<Button>(ChatButton(card));
            Assert.Equal(Visibility.Visible, avatar.Visibility);
            Assert.Same(Cursors.Hand, avatar.Cursor);
            Assert.Equal("Same name", AutomationProperties.GetName(avatar));
            avatar.RaiseEvent(new RoutedEventArgs(ButtonBase.ClickEvent));

            var target = new ChatTarget(hasSender ? "author" : "log-member", false);
            Assert.Equal(target, workspace.Selected?.Target);
            Assert.Contains(target.Path + "/messages", requests);
            Assert.Null(ChatButton(Card(message)));
        });
    }

    [Fact]
    public void ALoadedAvatarStaysOnScreenWhenTheRosterHandsTheTileTheSameMemberAgain()
    {
        RunSta(() =>
        {
            var png = "data:image/png;base64," + Convert.ToBase64String(ImageCodec.Png(BitmapSource.Create(2, 2, 96, 96, PixelFormats.Bgra32, null, new byte[16], 8)));
            var member = new ChatTarget("bot-x", false);
            ConversationEntry Entry(bool working, string avatar) => new(member, "ア", "", DateTimeOffset.Now, new Bot { Id = "bot-x", Name = "ア", DisplayName = "ア", Avatar = avatar }, null, Working: working);
            var tile = new AvatarTile { Entry = Entry(false, png) };
            Await(tile.LoadTask);
            var image = (Image)((Grid)tile.Child).Children.OfType<Image>().Single();
            Assert.NotNull(image.Source);
            tile.Entry = Entry(true, png);   // the same member and image, a new entry object
            Assert.NotNull(image.Source);   // never blank while it is read again
            Await(tile.LoadTask); Assert.NotNull(image.Source);
            tile.Entry = Entry(false, "");   // the member's picture was removed
            Await(tile.LoadTask); Assert.Null(image.Source);
            tile.Entry = new ConversationEntry(new ChatTarget("bot-y", false), "イ", "", DateTimeOffset.Now, null, null);
            Assert.Null(image.Source);   // another member does not show this member's picture
        });
    }

    // The picture must not paint over the frame at the rounded corners (the white frame of the profile's small image).
    [Fact]
    public void ThePictureStaysInsideTheFrameAtTheCorners() => RunSta(() =>
    {
        var tile = new AvatarTile { Width = 84, Height = 84, BorderBrush = Brushes.White, BorderThickness = new Thickness(3) };
        ((Grid)tile.Child).Children.OfType<Image>().Single().Source = BitmapSource.Create(1, 1, 96, 96, PixelFormats.Bgra32, null, new byte[] { 0, 0, 255, 255 }, 4);
        tile.Measure(new Size(84, 84)); tile.Arrange(new Rect(0, 0, 84, 84)); tile.UpdateLayout();
        var bitmap = new RenderTargetBitmap(84, 84, 96, 96, PixelFormats.Pbgra32); bitmap.Render(tile);
        if (Environment.GetEnvironmentVariable("BT_RENDER_DIR") is { } dir) { var png = new PngBitmapEncoder(); png.Frames.Add(BitmapFrame.Create(bitmap)); using var file = System.IO.File.Create(System.IO.Path.Combine(dir, "avatar-frame.png")); png.Save(file); }
        byte[] At(int x, int y) { var pixel = new byte[4]; bitmap.CopyPixels(new Int32Rect(x, y, 1, 1), pixel, 4, 0); return pixel; }
        Assert.True(At(42, 42)[1] < 80, "picture not drawn");
        // 45 degrees on the middle of the stroke of the top left corner (WPF's CornerRadius is the stroke's middle line).
        var at = (int)(1.5 + 84 * .31 * (1 - Math.Sqrt(.5)));
        Assert.True(At(at, at).All(channel => channel > 180), $"frame at {at}: {string.Join(",", At(at, at))}");
    });

    private static void Await(Task task) { var until = DateTime.UtcNow.AddSeconds(5); while (!task.IsCompleted) { if (DateTime.UtcNow > until) throw new TimeoutException(); var frame = new DispatcherFrame(); Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => frame.Continue = false)); Dispatcher.PushFrame(frame); Thread.Sleep(1); } task.GetAwaiter().GetResult(); }
    private static void RunSta(Action action) { Exception? failure = null; var thread = new Thread(() => { try { SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher)); action(); } catch (Exception error) { failure = error; } finally { Dispatcher.CurrentDispatcher.InvokeShutdown(); } }); thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join(); if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw(); }
}
