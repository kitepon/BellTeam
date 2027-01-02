using System.Net;
using System.Net.Http.Json;
using Avalonia;
using Avalonia.Input;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.LogicalTree;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class SeatControlBarTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public Task ModeReceiptAndInspectionSeparateSavedFromObserved(bool appliedLive) => Ui.Run(async () =>
    {
        using var server = new SeatServer { AppliedLive = appliedLive };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var bar = new SeatControlBar();
        bar.Attach(workspace, "b1");

        Click(bar, "Turbo");
        var receipt = appliedLive ? LinuxStrings.SeatControl_SubmittedLive : LinuxStrings.SeatControl_SavedOnly;
        await Until(() => HasLine(bar, receipt) && ButtonWith(bar, "確認あり").IsEnabled);
        Assert.Equal("supervised", server.ModeWrite?["runtimeMode"]);
        Assert.Equal("default", server.ModeWrite?["interactionMode"]);
        Click(bar, "席の状態");
        await Until(() => HasLine(bar, LinuxStrings.SeatControl_EffectiveUnconfirmed));
        Assert.True(HasLine(bar, LinuxStrings.SeatControl_SavedModel("sol", "中")));
        Assert.DoesNotContain(bar.GetLogicalDescendants().OfType<TextBlock>(), line => line.Text?.StartsWith("実効モデル") == true);
    });

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public Task UnavailableSeatControlsExplainWhyAndSkipUnsupportedInspection(bool legacyServer) => Ui.Run(async () =>
    {
        using var server = new SeatServer { CapabilityStatus = "unsupported", LegacyServer = legacyServer };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var bar = new SeatControlBar();
        bar.Attach(workspace, "b1");

        await Until(() => !ButtonWith(bar, "Turbo").IsHitTestVisible);
        Assert.False(ButtonWith(bar, LinuxStrings.SeatControl_PlanOff).IsHitTestVisible);
        // Unswitchable modes are plain status: no border, no hit target, and no standing paragraph.
        Assert.False(ButtonWith(bar, "Turbo").IsHitTestVisible);
        Assert.DoesNotContain(bar.GetLogicalDescendants().OfType<TextBlock>(), line => line.IsVisible && line.Text is { Length: > 0 });
        Click(bar, "席の状態");
        await Until(() => HasLine(bar, LinuxStrings.SeatControl_InspectionUnsupported));
        Assert.Equal(0, server.InspectionRequests);
    });

    [Fact]
    public Task UnsupportedPlanChipShowsItsTooltipOnHoverWithoutBecomingAButton() => Ui.Run(async () =>
    {
        using var server = new SeatServer { Harness = "grok" };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var bar = new SeatControlBar();
        var window = new Window { Width = 600, Height = 300, Content = bar };
        window.Show();
        bar.Attach(workspace, "b1");
        var plan = ButtonWith(bar, LinuxStrings.SeatControl_PlanOff);
        // Hit testing reads the rendered scene, so tick the headless renderer until the chip is on it.
        Border? host = null;
        await Until(() =>
        {
            Avalonia.Headless.AvaloniaHeadlessPlatform.ForceRenderTimerTick();
            host = plan.Bounds.Width > 0 && plan.TranslatePoint(new(plan.Bounds.Width / 2, plan.Bounds.Height / 2), window) is { } centre
                ? window.InputHitTest(centre) as Border : null;
            return host?.Child == plan;
        });

        Assert.Equal(LinuxStrings.SeatControl_PlanUnsupported(workspace.Harnesses.Label("grok")), ToolTip.GetTip(host!));
        Assert.False(plan.IsHitTestVisible || plan.Focusable);
        window.Close();
    });

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public Task ModelPillIsYellowAndNamesTheFallbackModelOnlyInFallback(bool inFallback) => Ui.Run(async () =>
    {
        using var server = new SeatServer { Fallback = inFallback ? new("claude", "opus", "high") : null };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var bar = new SeatControlBar();
        bar.Attach(workspace, "b1");

        var pill = ButtonWith(bar, SeatControlBar.PillText(workspace.Bots.Single()));
        Assert.Equal(inFallback ? "opus · " + EffortText.Label("high") : "sol · " + EffortText.Label("medium"), pill.Content);
        Assert.Equal(inFallback, pill.Background is Avalonia.Media.SolidColorBrush { Color: { R: 0xFF, G: 0xF1 } });
        Assert.True(pill.IsEnabled);
    });

    [Fact]
    public Task InspectorShowsSeatLivenessSeparatelyFromOperationSupport() => Ui.Run(async () =>
    {
        using var server = new SeatServer { SeatState = new("idle", "available") };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var bar = new SeatControlBar();
        bar.Attach(workspace, "b1");

        Click(bar, "席の状態");
        await Until(() => HasLine(bar, $"{LinuxStrings.SeatCapabilitiesWindow_ShowResult_1} · {LinuxStrings.SeatCapabilitiesWindow_Liveness_3}"));
        Assert.True(HasLine(bar, $"{LinuxStrings.SeatCapabilitiesWindow_OperationLabels_3} · {LinuxStrings.SeatCapabilitiesWindow_Liveness_6}"));
        Assert.True(HasLine(bar, $"{LinuxStrings.SeatCapabilitiesWindow_OperationLabels_4} · {LinuxStrings.SeatCapabilitiesWindow_Status_1}"));
    });

    [Fact]
    public Task InlinePickerLocalizesEffortAndClearsItForAnIncompatibleModel() => Ui.Run(async () =>
    {
        using var server = new SeatServer();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var bar = new SeatControlBar();
        bar.Attach(workspace, "b1");
        Click(bar, "sol · 中");
        await Until(() => bar.GetLogicalDescendants().OfType<ComboBox>().Count() == 2);

        var selectors = bar.GetLogicalDescendants().OfType<ComboBox>().ToArray();
        Assert.Equal(new FormOption("medium", "中"), selectors[1].SelectedItem);
        var fast = bar.GetLogicalDescendants().OfType<CheckBox>().Single();
        Assert.True(fast.IsEnabled);
        fast.IsChecked = true;
        selectors[0].SelectId("mini");
        Assert.Equal(new FormOption("", "CLIの既定"), selectors[1].SelectedItem);
        Assert.False(fast.IsEnabled);
        Assert.False(fast.IsChecked);
        Click(bar, "保存");
        await Until(() => HasLine(bar, LinuxStrings.SeatControl_SettingsSaved));
        Assert.Equal(new Dictionary<string, string> { ["model"] = "mini", ["reasoningEffort"] = "" }, server.ProfileWrite);
    });

    private static Button ButtonWith(SeatControlBar bar, string text) =>
        bar.GetLogicalDescendants().OfType<Button>().Single(button => Equals(button.Content, text));
    private static void Click(SeatControlBar bar, string text) => ButtonWith(bar, text).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    private static bool HasLine(SeatControlBar bar, string text) =>
        bar.GetLogicalDescendants().OfType<TextBlock>().Any(line => line.IsVisible && line.Text == text);
    private static async Task Until(Func<bool> ready)
    {
        for (var attempt = 0; attempt < 50 && !ready(); attempt++)
        {
            await Task.Delay(10);
            Dispatcher.UIThread.RunJobs();
        }
        Assert.True(ready());
    }

    private sealed class SeatServer : HttpMessageHandler
    {
        private readonly HttpMessageInvoker fallback = new(new FakeServer());
        private Bot bot = new() { Id = "b1", Name = "Seat", DisplayName = "Seat", Harness = "codex", Model = "sol", ReasoningEffort = "medium" };
        public ActiveFallback? Fallback { init => bot = bot with { ActiveFallback = value }; }
        public string Harness { init => bot = bot with { Harness = value }; }
        public bool AppliedLive { get; init; }
        public bool LegacyServer { get; init; }
        public SeatCapabilityState? SeatState { get; init; }
        public string CapabilityStatus { get; init; } = "supported";
        public Dictionary<string, string>? ModeWrite { get; private set; }
        public Dictionary<string, string>? ProfileWrite { get; private set; }
        public int InspectionRequests { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            switch (request.RequestUri!.AbsolutePath)
            {
                case "/api/bots":
                    return Reply(new { bots = new[] { bot } });
                case "/api/bots/b1/seat-capabilities":
                    if (LegacyServer) return new(HttpStatusCode.NotFound);
                    return Reply(new SeatCapabilitiesSnapshot { Schema = "bellteam.seat-capabilities.v1", Seat = SeatState, Capabilities = new()
                    {
                        ["mode_selection"] = new(CapabilityStatus), ["inspection"] = new(CapabilityStatus),
                    } });
                case "/api/bots/b1/seat-inspection":
                    InspectionRequests++;
                    return Reply(new SeatInspectionSnapshot { RuntimeMode = bot.RuntimeMode });
                case "/api/bots/b1/seat-control":
                    ModeWrite = (await request.Content!.ReadFromJsonAsync<Dictionary<string, string>>(cancellationToken: token))!;
                    bot = bot with { InteractionMode = ModeWrite["interactionMode"], RuntimeMode = ModeWrite["runtimeMode"] };
                    return Reply(new SeatControlResult { Ok = true, AppliedLive = AppliedLive, InteractionMode = bot.InteractionMode, RuntimeMode = bot.RuntimeMode });
                case "/api/models":
                    return Reply(new ModelsResponse { Models = new()
                    {
                        ["codex"] = new HarnessModels
                        {
                            DefaultModel = "sol", Efforts = ["medium", "low"],
                            Models = [new() { Id = "sol", Efforts = ["medium"], Fast = true }, new() { Id = "mini", Efforts = ["low"] }],
                        },
                    } });
                case "/api/bots/b1":
                    ProfileWrite = (await request.Content!.ReadFromJsonAsync<Dictionary<string, string>>(cancellationToken: token))!;
                    bot = bot with { Model = ProfileWrite["model"], ReasoningEffort = ProfileWrite["reasoningEffort"] };
                    return Reply(new { bot });
                default:
                    return await fallback.SendAsync(request, token);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) fallback.Dispose();
            base.Dispose(disposing);
        }

        private static HttpResponseMessage Reply(object body) => new() { Content = JsonContent.Create(body, options: BellApi.Json) };
    }
}
