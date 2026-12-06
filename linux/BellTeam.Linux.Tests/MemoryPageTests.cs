using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class MemoryPageTests
{
    [Fact]
    public void ValuesAreCheckedAgainstTheServersRanges()
    {
        Assert.Null(MemoryBudgetValues.Defaults.Problem());
        Assert.Contains("より小さく", (MemoryBudgetValues.Defaults with { SoftPercent = 70 }).Problem());
        Assert.Contains("1〜1024GB", (MemoryBudgetValues.Defaults with { LimitGb = 0.5 }).Problem());
        Assert.Contains("1〜1440分", (MemoryBudgetValues.Defaults with { IdleMinutes = 0 }).Problem());
        var info = new ContainerMemoryInfo(true, null, 64L << 30, 20L << 30, 4, 60, null);
        Assert.Null(info.Problem(null));
        Assert.Null(info.Problem(16));
        Assert.NotNull(info.Problem(3));
        Assert.NotNull(info.Problem(61));
    }

    [Fact]
    public void TheFirstSaveSendsAnExplicitNullRevisionAndTheApplyBodyAsksForRestartConfirmation()
    {
        var body = new MemoryBudgetRecord(null, MemoryBudgetValues.Defaults).UpdateBody(MemoryBudgetValues.Defaults with { LimitGb = 12 });
        Assert.True(body.ContainsKey("expectedRevision")); Assert.Null(body["expectedRevision"]);
        Assert.Equal(12.0, body["limitGb"]);
        var apply = ContainerMemoryInfo.ApplyBody(null, "id");
        Assert.Equal(true, apply["confirmContainerRestart"]); Assert.Null(apply["limitGb"]);
    }

    [Fact]
    public Task SavesTheBudgetWithTheRevisionAndAppliesTheContainerLimitOnlyAfterTheRestartIsConfirmed() => Ui.Run(async () =>
    {
        var backend = new Backend();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, backend));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var window = new SettingsWindow(workspace, compactHidden: []) { Width = 900, Height = 900 };
        window.Show();
        try
        {
            await window.SelectAsync(SettingsPage.Memory);
            Layout();
            Assert.Equal("55", Box(LinuxStrings.Memory_Soft_Hint).Text);

            Box(LinuxStrings.Memory_Soft_Hint).Text = "60"; Box(LinuxStrings.Memory_Hold_Hint).Text = "50";
            Click(LinuxStrings.Memory_Save);
            Assert.Null(backend.LastPatch);
            Assert.True(Contains("より小さく"));
            Box(LinuxStrings.Memory_Hold_Hint).Text = "80";
            Click(LinuxStrings.Memory_Save);
            await UntilAsync(() => Contains(LinuxStrings.Memory_Saved));
            Assert.Equal(Backend.Revision, backend.LastPatch!.Value.GetProperty("expectedRevision").GetString());
            Assert.Equal(60, backend.LastPatch.Value.GetProperty("softPercent").GetInt32());
            Assert.Equal(80, backend.LastPatch.Value.GetProperty("holdPercent").GetInt32());

            Box(LinuxStrings.Memory_Container_Hint).Text = "16";
            Click(LinuxStrings.Memory_Apply);
            Assert.True(Contains(LinuxStrings.Memory_Confirm));
            Assert.Null(backend.LastApply);
            Click(LinuxStrings.Memory_ConfirmYes);
            await UntilAsync(() => Contains("反映が完了しました"));
            Assert.True(backend.LastApply!.Value.GetProperty("confirmContainerRestart").GetBoolean());
            Assert.Equal(16, backend.LastApply.Value.GetProperty("limitGb").GetDouble());
            Assert.Equal(backend.LastApply.Value.GetProperty("requestId").GetString(), backend.OperationRead);
        }
        finally { window.Close(); }

        IEnumerable<Button> Buttons() => window.GetVisualDescendants().OfType<Button>();
        TextBox Box(string name) => window.GetVisualDescendants().OfType<TextBox>().First(box => AutomationProperties.GetName(box) == name);
        void Click(string label) { Buttons().First(button => Equals(button.Content, label)).RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Layout(); }
        void Layout() { Dispatcher.UIThread.RunJobs(); window.UpdateLayout(); }
        bool Contains(string label) { Layout(); return window.GetVisualDescendants().OfType<TextBlock>().Any(text => text.Text?.Contains(label, StringComparison.Ordinal) == true); }
        async Task UntilAsync(Func<bool> done) { for (var i = 0; i < 200 && !done(); i++) await Task.Delay(20); Assert.True(done()); }
    });

    private sealed class Backend : HttpMessageHandler
    {
        internal const string Revision = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        private string revision = Revision;
        private object settings = new { limitGb = (double?)null, softPercent = 55, holdPercent = 70, idleMinutes = 10 };
        internal JsonElement? LastPatch { get; private set; }
        internal JsonElement? LastApply { get; private set; }
        internal string? OperationRead { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            JsonElement Body() => JsonSerializer.Deserialize<JsonElement>(request.Content!.ReadAsStringAsync(token).GetAwaiter().GetResult());
            if (path == "/api/settings/memoryBudget")
            {
                if (request.Method == HttpMethod.Patch)
                {
                    LastPatch = Body();
                    revision = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
                    settings = new { limitGb = (double?)null, softPercent = LastPatch.Value.GetProperty("softPercent").GetInt32(), holdPercent = LastPatch.Value.GetProperty("holdPercent").GetInt32(), idleMinutes = 10 };
                }
                return Reply(new { memoryBudget = new { revision, settings } });
            }
            if (path == "/api/settings/memoryBudget/container")
                return Reply(new { container = new { supported = true, reason = (string?)null, hostTotalBytes = 64L << 30, containerLimitBytes = 20L << 30, configuredMemLimit = "20g", minGb = 4, maxGb = 60, operation = (object?)null } });
            if (path == "/api/settings/memoryBudget/apply-container")
            {
                LastApply = Body();
                return Reply(Operation("applying"), HttpStatusCode.Accepted);
            }
            if (path.StartsWith("/api/settings/memoryBudget/apply-container/", StringComparison.Ordinal))
            {
                OperationRead = path[(path.LastIndexOf('/') + 1)..];
                return Reply(Operation("completed"));
            }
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

        private object Operation(string phase) => new { operation = new { requestId = LastApply!.Value.GetProperty("requestId").GetString(), phase, execution = phase == "completed" ? "succeeded" : "pending", verification = phase == "completed" ? "succeeded" : "pending", rollback = "not_needed", error = (string?)null, limitGb = 16, limitBytes = 16L << 30, updatedAt = "2026-12-06T00:00:00Z" } };
        private static Task<HttpResponseMessage> Reply(object body, HttpStatusCode status = HttpStatusCode.OK) => Task.FromResult(new HttpResponseMessage(status) { Content = JsonContent.Create(body) });
    }
}
