using System.Net;
using System.Text;
using System.Text.Json;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class RetentionViewTests
{
    [Fact]
    public Task SavesOnlyTheOfferedKindsAndSetsUpTheNas() => Ui.Run(async () =>
    {
        var server = new Server();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var view = new RetentionView(workspace, CancellationToken.None, _ => { });
        var window = new Window { Content = view, Width = 480, Height = 1400 };
        window.Show();
        try
        {
            var load = view.LoadAsync();
            await Task.WhenAny(load, Task.Delay(8000)); Layout();
            Assert.True(load.IsCompleted, string.Join(" | ", window.GetVisualDescendants().OfType<TextBlock>().Select(text => text.Text)));
            // Held run: says nothing is deleted, not that old data is deleted; drive is absent from this server.
            Assert.True(Contains(LinuxStrings.Retention_NoChoice));
            Assert.False(Contains(LinuxStrings.Retention_DeleteText));
            Assert.DoesNotContain(window.GetVisualDescendants().OfType<RadioButton>(), radio => Equals(radio.Content, LinuxStrings.Retention_DriveChoice));

            var nas = window.GetVisualDescendants().OfType<RadioButton>().First(radio => Equals(radio.Content, LinuxStrings.Retention_NasChoice));
            nas.IsChecked = true; nas.RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Layout();
            var boxes = window.GetVisualDescendants().OfType<TextBox>().Where(box => box.PlaceholderText is not null).ToDictionary(box => box.PlaceholderText!);
            boxes[LinuxStrings.Retention_Server].Text = "nas.local"; boxes[LinuxStrings.Retention_Share].Text = "s"; boxes[LinuxStrings.Retention_User].Text = "u";
            boxes[LinuxStrings.Retention_Password].Text = "pw";
            await Click(LinuxStrings.Retention_Connect);
            Assert.True(Contains(LinuxStrings.Retention_auth_failed));
            Assert.Equal("pw", boxes[LinuxStrings.Retention_Password].Text);
            await Click(LinuxStrings.Retention_Connect);
            Assert.Equal("", boxes[LinuxStrings.Retention_Password].Text);
            Assert.Equal("nas", server.Bodies[^1].GetProperty("kind").GetString());

            await Click(LinuxStrings.Retention_Save);
            var sent = server.Bodies[^1];
            Assert.Equal("move", sent.GetProperty("mode").GetString());
            Assert.Equal("nas", sent.GetProperty("destination").GetString());
            Assert.True(Contains(LinuxStrings.Retention_KindLattice)); Assert.True(Contains(LinuxStrings.Retention_LatticeNote));
            Assert.Equal(["chat", "lattice"], sent.GetProperty("days").EnumerateObject().Select(day => day.Name));
        }
        finally { window.Close(); }

        async Task Click(string label)
        {
            var button = window.GetVisualDescendants().OfType<Button>().First(item => Equals(item.Content, label));
            button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            for (var i = 0; i < 20; i++) { await Task.Delay(25); Dispatcher.UIThread.RunJobs(); }
            Layout();
        }
        void Layout() { Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); }
        bool Contains(string label) => window.GetVisualDescendants().OfType<TextBlock>().Any(text => text.Text?.Contains(label, StringComparison.Ordinal) == true);
    });

    private sealed class Server : HttpMessageHandler
    {
        public List<JsonElement> Bodies { get; } = [];
        private int setups;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (request.Content is { } content && path.StartsWith("/api/retention", StringComparison.Ordinal)) Bodies.Add(JsonDocument.Parse(await content.ReadAsStringAsync(token)).RootElement.Clone());
            if (path == "/api/retention")
                return Json(HttpStatusCode.OK, """{"policy":{"version":1,"mode":"delete","destination":null,"days":{"chat":90,"lattice":90}},"destinations":{"nas":{"ready":false,"reason":"not_configured"}},"lastRun":null,"waiting":"no_choice"}""");
            if (path == "/api/retention/destination")
                return ++setups == 1
                    ? Json(HttpStatusCode.UnprocessableEntity, """{"error":"RETENTION_DESTINATION_UNREACHABLE","reason":"auth_failed"}""")
                    : Json(HttpStatusCode.OK, """{"destination":{"ready":true,"server":"nas.local","share":"s","folder":"","user":"u"}}""");
            if (path == "/api/retention/policy")
                return Json(HttpStatusCode.OK, """{"policy":{"version":1,"mode":"move","destination":"nas","days":{"chat":90}}}""");
            return path == "/api/bots" ? Json(HttpStatusCode.OK, """{"bots":[]}""") : path == "/api/rooms" ? Json(HttpStatusCode.OK, """{"rooms":[]}""") : Json(HttpStatusCode.NotFound, "{}");
        }

        private static HttpResponseMessage Json(HttpStatusCode status, string body) => new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }
}
