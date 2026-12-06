using System.Net;
using System.Net.Http.Json;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class ExclusionsPageTests
{
    [Fact]
    public Task AnEntryIsRemovedOnlyOnTheSecondPressAndTheListIsReadAgain() => Ui.Run(async () =>
    {
        var backend = new Backend();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, backend));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var window = new SettingsWindow(workspace, compactHidden: []) { Width = 900, Height = 900 };
        window.Show();
        try
        {
            await window.SelectAsync(SettingsPage.Exclusions);
            await UntilAsync(() => Contains("sleep 60"));
            var remove = LinuxStrings.Stops_RemoveName("sleep 60");
            Press(remove);
            Assert.Null(backend.Removed);
            Assert.True(Contains(LinuxStrings.Exclusions_Confirm("sleep 60")));
            Press(remove);
            await UntilAsync(() => backend.Removed == "e1" && Contains(RunningExclusions.Empty));
        }
        finally { window.Close(); }

        void Layout() { Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); }
        void Press(string name) { window.GetVisualDescendants().OfType<Button>().First(button => AutomationProperties.GetName(button) == name).RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Layout(); }
        bool Contains(string label) { Layout(); return window.GetVisualDescendants().OfType<TextBlock>().Any(text => text.Text?.Contains(label, StringComparison.Ordinal) == true); }
        async Task UntilAsync(Func<bool> done) { for (var i = 0; i < 200 && !done(); i++) await Task.Delay(20); Assert.True(done()); }
    });

    private sealed class Backend : HttpMessageHandler
    {
        internal string? Removed { get; private set; }
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == RunningExclusions.Path)
                return Reply(new { entries = Removed is null ? new[] { new { id = "e1", kind = "process", exe = "sleep", args = new[] { "60" }, scope = "all" } } : [], pending = Array.Empty<string>() });
            if (path == RunningExclusions.Path + "/e1" && request.Method == HttpMethod.Delete) { Removed = "e1"; return Reply(new { removed = true }); }
            return path switch
            {
                "/api/session" => Reply(new { authenticated = true, authMode = "local" }),
                "/api/setup" => Reply(new { phase = "ready", harnesses = Array.Empty<string>(), complete = true }),
                "/api/bots" => Reply(new { bots = Array.Empty<string>() }),
                "/api/rooms" => Reply(new { rooms = Array.Empty<string>() }),
                "/api/queue" => Reply(new { items = Array.Empty<string>() }),
                _ => Reply(new { }, HttpStatusCode.NotFound)
            };
        }
        private static Task<HttpResponseMessage> Reply(object body, HttpStatusCode status = HttpStatusCode.OK) => Task.FromResult(new HttpResponseMessage(status) { Content = JsonContent.Create(body) });
    }
}
