using System.Net;
using System.Text;
using System.Text.Json;
using Avalonia.Automation;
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
            // A server without Throughline: no row and no note for it.
            Assert.False(Contains(LinuxStrings.Retention_KindThroughline));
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

    // data-retention.md "Settings contract": the groups follow the mode, Throughline is red in both, delete mode leaves work folders alone.
    [Fact]
    public Task GroupsTheKindsByWhatTheModeDoes() => Ui.Run(async () =>
    {
        var server = new Server("""{"policy":{"version":1,"mode":"delete","destination":null,"days":{"chat":90,"workdirs":14,"transcripts":30,"projects":14,"lattice":30,"throughline":7}},"destinations":{"nas":{"ready":true}},"lastRun":null}""");
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var view = new RetentionView(workspace, CancellationToken.None, _ => { });
        var window = new Window { Content = view, Width = 360, Height = 2000 };
        window.Show();
        try
        {
            await view.LoadAsync(); Layout();
            Assert.Equal([LinuxStrings.Retention_GroupDeleted, LinuxStrings.Retention_KindChat, LinuxStrings.Retention_KindTranscripts, LinuxStrings.Retention_KindLattice, LinuxStrings.Retention_KindProjects, LinuxStrings.Retention_KindThroughline,
                LinuxStrings.Retention_GroupKept, LinuxStrings.Retention_KindWorkdirs], Headings());
            Assert.False(Picker(LinuxStrings.Retention_KindWorkdirs).IsEnabled);
            Assert.True(Picker(LinuxStrings.Retention_KindThroughline).IsEnabled);
            Assert.Same(BellTheme.Red, Line(LinuxStrings.Retention_ThroughlineNote).Foreground);
            Assert.Contains(Texts(), text => text.Text == LinuxStrings.Retention_WorkdirsKeptNote);

            await Click(LinuxStrings.Retention_Save);
            Assert.Equal(14, server.Bodies[^1].GetProperty("days").GetProperty("workdirs").GetInt32());
            Assert.Equal(7, server.Bodies[^1].GetProperty("days").GetProperty("throughline").GetInt32());

            var nas = window.GetVisualDescendants().OfType<RadioButton>().First(radio => Equals(radio.Content, LinuxStrings.Retention_NasChoice));
            nas.IsChecked = true; nas.RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Layout();
            Assert.Equal([LinuxStrings.Retention_GroupMoved, LinuxStrings.Retention_KindChat, LinuxStrings.Retention_KindWorkdirs, LinuxStrings.Retention_KindTranscripts, LinuxStrings.Retention_KindLattice,
                LinuxStrings.Retention_GroupNoCopy, LinuxStrings.Retention_KindProjects, LinuxStrings.Retention_KindThroughline], Headings());
            Assert.True(Picker(LinuxStrings.Retention_KindWorkdirs).IsEnabled);
            Assert.Same(BellTheme.Red, Line(LinuxStrings.Retention_ThroughlineNote).Foreground);
        }
        finally { window.Close(); }

        IEnumerable<TextBlock> Texts() => window.GetVisualDescendants().OfType<TextBlock>();
        TextBlock Line(string text) => Texts().Single(line => line.Text == text);
        // Group headings and kind names in screen order; the pickers' own text is left out.
        string[] Headings() => view.Children.Select(child => child is DockPanel row ? row.Children.OfType<TextBlock>().SingleOrDefault()?.Text : (child as TextBlock)?.Text)
            .Where(text => text is not null && new[] { LinuxStrings.Retention_GroupDeleted, LinuxStrings.Retention_GroupKept, LinuxStrings.Retention_GroupMoved, LinuxStrings.Retention_GroupNoCopy,
                LinuxStrings.Retention_KindChat, LinuxStrings.Retention_KindWorkdirs, LinuxStrings.Retention_KindTranscripts, LinuxStrings.Retention_KindProjects, LinuxStrings.Retention_KindLattice, LinuxStrings.Retention_KindThroughline }.Contains(text)).ToArray()!;
        ComboBox Picker(string kind) => window.GetVisualDescendants().OfType<ComboBox>().Single(box => AutomationProperties.GetName(box) == kind);
        async Task Click(string label)
        {
            var button = window.GetVisualDescendants().OfType<Button>().First(item => Equals(item.Content, label));
            button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            for (var i = 0; i < 20; i++) { await Task.Delay(25); Dispatcher.UIThread.RunJobs(); }
            Layout();
        }
        void Layout() { Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); }
    });

    private sealed class Server(string? state = null) : HttpMessageHandler
    {
        public List<JsonElement> Bodies { get; } = [];
        private int setups;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (request.Content is { } content && path.StartsWith("/api/retention", StringComparison.Ordinal)) Bodies.Add(JsonDocument.Parse(await content.ReadAsStringAsync(token)).RootElement.Clone());
            if (path == "/api/retention")
                return Json(HttpStatusCode.OK, state ?? """{"policy":{"version":1,"mode":"delete","destination":null,"days":{"chat":90,"lattice":90}},"destinations":{"nas":{"ready":false,"reason":"not_configured"}},"lastRun":null,"waiting":"no_choice"}""");
            if (path == "/api/retention/destination")
                return ++setups == 1
                    ? Json(HttpStatusCode.UnprocessableEntity, """{"error":"RETENTION_DESTINATION_UNREACHABLE","reason":"auth_failed"}""")
                    : Json(HttpStatusCode.OK, """{"destination":{"ready":true,"server":"nas.local","share":"s","folder":"","user":"u"}}""");
            if (path == "/api/retention/policy")
                return Json(HttpStatusCode.OK, state is null ? """{"policy":{"version":1,"mode":"move","destination":"nas","days":{"chat":90}}}""" : $$"""{"policy":{{JsonDocument.Parse(state).RootElement.GetProperty("policy").GetRawText()}}}""");
            return path == "/api/bots" ? Json(HttpStatusCode.OK, """{"bots":[]}""") : path == "/api/rooms" ? Json(HttpStatusCode.OK, """{"rooms":[]}""") : Json(HttpStatusCode.NotFound, "{}");
        }

        private static HttpResponseMessage Json(HttpStatusCode status, string body) => new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }
}
