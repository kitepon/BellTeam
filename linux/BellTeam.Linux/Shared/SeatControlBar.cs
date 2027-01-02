using System.Net;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class SeatControlBar : StackPanel
{
    private readonly Button planBtn = PillButton();
    // A status-styled chip takes no pointer, so the "plan is unsupported" tooltip sits on this host around it.
    private readonly Border planHost = new() { Background = Brushes.Transparent };
    private readonly Button runtimeBtn = PillButton();
    private readonly Button modelBtn = PillButton();
    private readonly Button inspectBtn = PillButton();
    private readonly TextBlock availability = Line();
    private readonly TextBlock feedback = Line();
    private readonly Border panelHost = new() { IsVisible = false, Background = BellTheme.Canvas, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(12), Padding = new Thickness(12), Margin = new Thickness(0, 6, 0, 0) };
    private SeatTarget? target;
    private SeatCapabilitiesSnapshot? capabilities;
    private SeatCapabilitiesReadStatus? capabilityStatus;
    private string? capabilityError;
    private int capabilityRequest;
    private bool missingEndpoint, busy;
    private SeatControlResult? lastMode;
    private string? activePanel;

    private sealed record SeatTarget(LinuxWorkspace Model, BellApi Api, string Id, string Harness, CancellationToken Token)
    {
        public Bot? Bot => Model.Bots.FirstOrDefault(bot => bot.Id == Id);
    }

    public SeatControlBar()
    {
        Margin = new Thickness(0, 0, 0, 6);
        IsVisible = false;
        planBtn.Click += async (_, _) => await SetModesAsync(changePlan: true);
        runtimeBtn.Click += async (_, _) => await SetModesAsync(changePlan: false);
        modelBtn.Click += async (_, _) => await TogglePanelAsync("model");
        inspectBtn.Click += async (_, _) => await TogglePanelAsync("inspect");
        // A long model name wraps in a narrow conversation instead of being cut.
        modelBtn.ContentTemplate = new Avalonia.Controls.Templates.FuncDataTemplate<string>((_, _) => new TextBlock { [!TextBlock.TextProperty] = new Avalonia.Data.Binding(), TextWrapping = TextWrapping.Wrap });
        var pills = new WrapPanel();
        planHost.Child = planBtn;
        foreach (var button in new[] { planBtn, runtimeBtn, modelBtn, inspectBtn }) button.Margin = new Thickness(0, 0, 6, 4);
        foreach (var chip in new Control[] { planHost, runtimeBtn, modelBtn, inspectBtn }) pills.Children.Add(chip);
        Children.Add(pills);
        Children.Add(availability);
        Children.Add(feedback);
        Children.Add(panelHost);
    }

    public void Attach(LinuxWorkspace? model, string? id)
    {
        var bot = model?.Bots.FirstOrDefault(bot => bot.Id == id);
        var next = model?.Api is { } api && bot is not null ? new SeatTarget(model, api, bot.Id, bot.Harness, model.ConnectionToken) : null;
        if (!Equals(target, next))
        {
            target = next;
            capabilities = null;
            capabilityStatus = null;
            capabilityError = null;
            missingEndpoint = busy = false;
            lastMode = null;
            ClosePanel();
            ShowFeedback(null);
            if (next is not null) _ = ReadCapabilitiesAsync(next);
        }
        Refresh();
    }

    private bool IsCurrent(SeatTarget seat) => ReferenceEquals(target, seat) && !seat.Token.IsCancellationRequested;
    private string? Capability(string operation) => capabilities?.Capabilities?.GetValueOrDefault(operation)?.Status;
    private bool CanSetModes => !busy && !missingEndpoint && capabilityStatus != SeatCapabilitiesReadStatus.MemberMissing && Capability("mode_selection") != "unsupported";

    private void Refresh()
    {
        var bot = target?.Bot;
        IsVisible = bot is not null;
        if (bot is null) return;

        var plan = (lastMode?.InteractionMode ?? bot.InteractionMode) == "plan";
        var supervised = (lastMode?.RuntimeMode ?? bot.RuntimeMode) == "supervised";
        var harnesses = target!.Model.Harnesses;
        var planSupported = harnesses.PlanSupported(bot.Harness);
        // Modes the seat cannot switch read as plain status; switchable ones stay buttons (Plan オフ is the standard, Turbo and 確認あり are the separate approval axis).
        var switchable = !missingEndpoint && capabilityStatus != SeatCapabilitiesReadStatus.MemberMissing && Capability("mode_selection") != "unsupported";
        planBtn.Content = plan ? LinuxStrings.SeatControl_PlanOn : LinuxStrings.SeatControl_PlanOff;
        planBtn.IsEnabled = CanSetModes && planSupported;
        AsStatus(planBtn, !(switchable && planSupported));
        planBtn.BorderBrush = plan ? BellTheme.Violet : BellTheme.Line;
        planBtn.Foreground = !planSupported ? BellTheme.Muted : (plan ? BellTheme.Violet : BellTheme.Ink);
        ToolTip.SetTip(planHost, planSupported ? null : LinuxStrings.SeatControl_PlanUnsupported(harnesses.Label(bot.Harness)));
        runtimeBtn.Content = supervised ? LinuxStrings.SeatControl_Supervised : "Turbo";
        runtimeBtn.IsEnabled = CanSetModes;
        AsStatus(runtimeBtn, !switchable);
        runtimeBtn.BorderBrush = supervised ? Brushes.DarkOrange : BellTheme.Line;
        runtimeBtn.Foreground = supervised ? Brushes.DarkOrange : BellTheme.Ink;
        modelBtn.Content = PillText(bot);
        // In fallback the pill is yellow and names the fallback model, not the configured one.
        var fallback = bot.ActiveFallback is not null;
        modelBtn.Background = fallback ? FallbackFill : BellTheme.Canvas;
        modelBtn.BorderBrush = fallback ? FallbackBorder : BellTheme.Line;
        modelBtn.Foreground = fallback ? FallbackInk : BellTheme.Ink;
        modelBtn.IsEnabled = !busy;
        inspectBtn.Content = LinuxStrings.SeatControl_Inspection;
        availability.Text = capabilityError;
        availability.IsVisible = capabilityError is not null;
    }

    private static readonly IBrush FallbackFill = new SolidColorBrush(Color.Parse("#FFF1B8")), FallbackBorder = new SolidColorBrush(Color.Parse("#D9A400")), FallbackInk = new SolidColorBrush(Color.Parse("#3D2E00"));

    // members/profiles.md "Model pill display label": the name comes from the shared helper.
    internal static string PillText(Bot bot)
    {
        var name = ModelPill.Name(bot);
        if (bot.ActiveFallback is { } fallback)
            return fallback.ReasoningEffort is { Length: > 0 } effort ? $"{name} · {EffortText.Label(effort)}" : name;
        var label = name.Length == 0 ? LinuxStrings.SeatControl_DefaultModel : name;
        if (bot.ReasoningEffort.Length != 0) label += $" · {EffortText.Label(bot.ReasoningEffort)}";
        return bot.FastMode ? label + " ⚡" : label;
    }

    private static void AsStatus(Button button, bool status)
    {
        button.IsHitTestVisible = button.Focusable = !status;
        if (status) button.IsEnabled = true; // the disabled template would paint a grey pill; a status stays plain text
        button.BorderThickness = new Thickness(status ? 0 : 1);
        button.Background = status ? Brushes.Transparent : BellTheme.Canvas;
        if (status) button.Foreground = BellTheme.Muted;
    }

    private async Task ReadCapabilitiesAsync(SeatTarget seat)
    {
        var request = ++capabilityRequest;
        try
        {
            var result = await seat.Api.ReadSeatCapabilitiesAsync(seat.Id, seat.Token);
            if (!IsCurrent(seat) || request != capabilityRequest) return;
            capabilities = result.Snapshot;
            capabilityStatus = result.Status;
            missingEndpoint = result.Status == SeatCapabilitiesReadStatus.RouteUnavailable;
            capabilityError = result.Status switch
            {
                SeatCapabilitiesReadStatus.MemberMissing => LinuxStrings.SeatCapabilitiesWindow_ShowResult_4,
                _ => null,
            };
        }
        catch (Exception error)
        {
            if (!IsCurrent(seat) || request != capabilityRequest) return;
            capabilities = null;
            capabilityStatus = null;
            missingEndpoint = false;
            capabilityError = LinuxStrings.SeatControl_Unavailable(error.Message);
        }
        Refresh();
    }

    private async Task SetModesAsync(bool changePlan)
    {
        if (target is not { Bot: { } bot } seat || !CanSetModes || (changePlan && !seat.Model.Harnesses.PlanSupported(bot.Harness))) return;
        var plan = lastMode?.InteractionMode ?? bot.InteractionMode;
        var runtime = lastMode?.RuntimeMode ?? bot.RuntimeMode;
        busy = true;
        ShowFeedback(null);
        Refresh();
        try
        {
            var result = await seat.Api.SetSeatModesAsync(seat.Id, changePlan ? (plan == "plan" ? "default" : "plan") : plan,
                changePlan ? runtime : (runtime == "supervised" ? "turbo" : "supervised"), seat.Token);
            if (!IsCurrent(seat)) return;
            lastMode = result;
            ShowFeedback(result.AppliedLive ? LinuxStrings.SeatControl_SubmittedLive : LinuxStrings.SeatControl_SavedOnly);
            await seat.Model.RefreshAsync();
            if (IsCurrent(seat)) lastMode = null;
        }
        catch (Exception error)
        {
            if (IsCurrent(seat)) ShowFeedback(EditorText.Failure(error), error: true);
        }
        finally
        {
            if (IsCurrent(seat))
            {
                busy = false;
                Refresh();
            }
        }
    }

    private void ShowFeedback(string? text, bool error = false)
    {
        feedback.Text = text;
        feedback.IsVisible = text is not null;
        feedback.Foreground = error ? BellTheme.Red : BellTheme.Muted;
    }

    private void ClosePanel()
    {
        activePanel = null;
        panelHost.Child = null;
        panelHost.IsVisible = false;
    }

    private async Task TogglePanelAsync(string panel)
    {
        if (activePanel == panel) { ClosePanel(); return; }
        if (target is not { } seat) return;
        activePanel = panel;
        panelHost.IsVisible = true;
        if (panel == "model") await RenderModelPanelAsync(seat);
        else await RenderInspectPanelAsync(seat);
    }

    private async Task RenderModelPanelAsync(SeatTarget seat)
    {
        if (seat.Bot is not { } bot) return;
        var loading = Line(EditorText.LoadingModels);
        panelHost.Child = loading;
        try
        {
            var catalog = await seat.Api.GetAsync<ModelsResponse>("/api/models", seat.Token);
            if (!IsCurrent(seat) || panelHost.Child != loading) return;
            var selection = new ModelSelection(bot.Harness, bot.Model, bot.ReasoningEffort);
            selection.SetCatalog(catalog.Models);
            var harness = catalog.Models.GetValueOrDefault(bot.Harness);
            var models = new List<FormOption> { new("", LinuxStrings.MemberEditors_Render_1) };
            if (harness is not null) models.AddRange(harness.Models.Select(model => new FormOption(model.Id, model.Label)));
            if (bot.Model.Length != 0 && models.All(option => option.Id != bot.Model)) models.Add(new(bot.Model, bot.Model));

            var model = FormUi.Popup(LinuxStrings.MemberEditors_ModelPicker_2, models, bot.Model);
            var effort = FormUi.Popup(LinuxStrings.MemberEditors_ModelPicker_3, [], null);
            var fast = new CheckBox { Content = LinuxStrings.MemberEditors_fast_1, IsChecked = bot.FastMode };
            var fastReason = Line();
            var invalidCatalog = harness is null || harness.Error is not null;
            model.IsEnabled = effort.IsEnabled = !invalidCatalog;

            void ShowFastRule()
            {
                var reason = selection.FastUnavailableReason;
                if (!bot.FastMode && fast.IsChecked == true && reason is not null) fast.IsChecked = false;
                fast.IsEnabled = fast.IsChecked == true || reason is null;
                fastReason.IsVisible = reason is not null;
                fastReason.Text = reason;
            }

            void ShowEfforts()
            {
                var options = new List<FormOption> { new("", LinuxStrings.MemberEditors_Render_1) };
                options.AddRange(selection.Efforts.Where(value => value.Length != 0).Select(value => new FormOption(value, EffortText.Label(value))));
                if (selection.Effort.Length != 0 && options.All(option => option.Id != selection.Effort))
                    options.Add(new(selection.Effort, EffortText.Label(selection.Effort)));
                effort.SetOptions(options);
                effort.SelectId(selection.Effort);
                ShowFastRule();
            }

            ShowEfforts();
            model.SelectionChanged += (_, _) =>
            {
                if (model.SelectedId() is not { } value) return;
                selection.Effort = effort.SelectedId() ?? "";
                selection.SelectModel(value);
                ShowEfforts();
            };
            fast.IsCheckedChanged += (_, _) => ShowFastRule();

            var save = new Button { Content = LinuxStrings.SeatControl_Save, Background = BellTheme.Violet, Foreground = Brushes.White };
            var content = new StackPanel { Spacing = 8 };
            save.Click += async (_, _) =>
            {
                if (!IsCurrent(seat)) return;
                save.IsEnabled = false;
                try
                {
                    await seat.Api.PatchBotModelAsync(bot.Id, selection.Model, effort.SelectedId() ?? "", fast.IsChecked == true, bot.FastMode, seat.Token);
                    if (!IsCurrent(seat)) return;
                    if (panelHost.Child == content) ClosePanel();
                    ShowFeedback(LinuxStrings.SeatControl_SettingsSaved);
                    await seat.Model.RefreshAsync();
                    if (IsCurrent(seat)) Refresh();
                }
                catch (Exception error) { if (IsCurrent(seat)) ShowFeedback(EditorText.Failure(error), error: true); }
                finally { save.IsEnabled = true; }
            };

            var row = new WrapPanel();
            foreach (var control in new Control[] { model, effort, fast })
            {
                control.Margin = new Thickness(0, 0, 8, 4);
                row.Children.Add(control);
            }
            content.Children.Add(Line(LinuxStrings.SeatControl_ModelTitle(bot.DisplayName)));
            content.Children.Add(row);
            content.Children.Add(fastReason);
            content.Children.Add(PanelButtons(save));
            panelHost.Child = content;
        }
        catch (Exception error)
        {
            if (IsCurrent(seat) && panelHost.Child == loading) panelHost.Child = PanelButtons(Line(error.Message));
        }
    }

    private async Task RenderInspectPanelAsync(SeatTarget seat)
    {
        if (!IsCurrent(seat) || seat.Bot is not { } bot) return;
        var loading = Line(LinuxStrings.SeatControl_LoadingInspection);
        panelHost.Child = loading;
        await ReadCapabilitiesAsync(seat);
        if (!IsCurrent(seat) || panelHost.Child != loading) return;
        SeatInspectionSnapshot? info = null;
        string? unavailable = null;
        if (capabilityStatus == SeatCapabilitiesReadStatus.MemberMissing) unavailable = LinuxStrings.SeatCapabilitiesWindow_ShowResult_4;
        else if (missingEndpoint || Capability("inspection") == "unsupported") unavailable = LinuxStrings.SeatControl_InspectionUnsupported;
        else
        {
            try { info = await seat.Api.GetSeatInspectionAsync(seat.Id, seat.Token); }
            catch (Exception error)
            {
                unavailable = error is BellApiException { Status: HttpStatusCode.NotFound, Code: "BOT_NOT_FOUND" }
                    ? LinuxStrings.SeatCapabilitiesWindow_ShowResult_4
                    : IsMissingEndpoint(error) ? LinuxStrings.SeatControl_InspectionUnsupported : LinuxStrings.SeatControl_Unavailable(error.Message);
            }
        }
        if (!IsCurrent(seat) || panelHost.Child != loading) return;

        var content = new StackPanel { Spacing = 6 };
        content.Children.Add(Line(LinuxStrings.SeatControl_InspectionTitle(bot.DisplayName)));
        content.Children.Add(Line(LinuxStrings.SeatControl_SavedModel(
            string.IsNullOrEmpty(bot.Model) ? LinuxStrings.MemberEditors_Render_1 : bot.Model, EffortText.Label(bot.ReasoningEffort))));
        var plan = (info?.InteractionMode ?? lastMode?.InteractionMode ?? bot.InteractionMode) == "plan" ? LinuxStrings.SeatControl_PlanOn : LinuxStrings.SeatControl_PlanOff;
        var runtime = (info?.RuntimeMode ?? lastMode?.RuntimeMode ?? bot.RuntimeMode) == "supervised" ? LinuxStrings.SeatControl_Supervised : "Turbo";
        content.Children.Add(Line(LinuxStrings.SeatControl_SavedModes(plan, runtime)));
        if (info?.Harness is { } harness)
            content.Children.Add(Line(capabilities?.Seat is null && info.State is { } state ? $"{harness} · {state}" : harness));
        if (capabilities is { } snapshot)
        {
            content.Children.Add(Line($"{LinuxStrings.SeatCapabilitiesWindow_ShowResult_1} · {Liveness(snapshot.Seat)}"));
            foreach (var line in OperationLines(snapshot)) content.Children.Add(Line(line));
        }
        else if (capabilityStatus == SeatCapabilitiesReadStatus.ObservationUnavailable)
            content.Children.Add(Line(LinuxStrings.SeatCapabilitiesWindow_ShowResult_5));
        var effective = info?.Effective;
        content.Children.Add(Line(unavailable ?? (effective is null ? LinuxStrings.SeatControl_EffectiveUnconfirmed
            : LinuxStrings.SeatControl_Effective(effective.Model ?? LinuxStrings.SeatControl_Unconfirmed,
                effective.Effort is { Length: > 0 } value ? EffortText.Label(value) : LinuxStrings.SeatControl_Unconfirmed,
                effective.Mode ?? LinuxStrings.SeatControl_Unconfirmed))));
        if (info?.McpServers is { Length: > 0 } servers)
        {
            content.Children.Add(Line(LinuxStrings.SeatControl_McpTitle));
            foreach (var server in servers)
            {
                var row = new WrapPanel { Children = { Line($"{server.DisplayName} ({server.Status ?? LinuxStrings.SeatControl_Unconfirmed})") } };
                if (Capability("mcp_controls") == "supported" && info.Harness == "claude-machine")
                {
                    var reconnect = new Button { Content = LinuxStrings.SeatControl_Reconnect };
                    reconnect.Click += async (_, _) =>
                    {
                        if (!IsCurrent(seat)) return;
                        reconnect.IsEnabled = false;
                        try
                        {
                            await seat.Api.ReconnectSeatMcpAsync(seat.Id, server.DisplayName, seat.Token);
                            if (IsCurrent(seat) && panelHost.Child == content) await RenderInspectPanelAsync(seat);
                        }
                        catch (Exception error) { if (IsCurrent(seat)) ShowFeedback(EditorText.Failure(error), error: true); }
                        finally { reconnect.IsEnabled = true; }
                    };
                    row.Children.Add(reconnect);
                }
                content.Children.Add(row);
            }
        }

        var refresh = new Button { Content = LinuxStrings.SeatControl_Refresh };
        refresh.Click += async (_, _) => await RenderInspectPanelAsync(seat);
        content.Children.Add(PanelButtons(refresh));
        panelHost.Child = content;
    }

    private static string Liveness(SeatCapabilityState? seat) => (seat?.TemporaryAvailability, seat?.State) switch
    {
        ("available", "busy") => LinuxStrings.LatticeWindow_RenderToolbar_6,
        ("available", "blocked") => LinuxStrings.SeatCapabilitiesWindow_Liveness_2,
        ("available", _) => LinuxStrings.SeatCapabilitiesWindow_Liveness_3,
        ("temporarily_unavailable", "hibernated") => LinuxStrings.GoalViews_Title_6,
        ("temporarily_unavailable", _) => LinuxStrings.SeatCapabilitiesWindow_Liveness_5,
        _ => LinuxStrings.SeatCapabilitiesWindow_Liveness_6,
    };

    private static IEnumerable<string> OperationLines(SeatCapabilitiesSnapshot snapshot)
    {
        (string Key, string Label)[] operations =
        [
            ("stream_read", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_1),
            ("approval_inspect_respond", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_2),
            ("stream_answer", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_3),
            ("mode_selection", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_4),
            ("inspection", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_5),
            ("compact", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_6),
            ("review", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_7),
            ("mcp_controls", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_8),
            ("revert", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_9),
        ];
        yield return LinuxStrings.SeatCapabilitiesWindow_ShowResult_2;
        foreach (var (key, label) in operations)
        {
            var status = snapshot.Capabilities?.GetValueOrDefault(key)?.Status switch
            {
                "supported" => LinuxStrings.SeatCapabilitiesWindow_Status_1,
                "unsupported" => LinuxStrings.SeatCapabilitiesWindow_Status_2,
                _ => LinuxStrings.SeatCapabilitiesWindow_Liveness_6,
            };
            yield return $"{label} · {status}";
        }
    }

    private WrapPanel PanelButtons(Control first)
    {
        var close = new Button { Content = LinuxStrings.SeatControl_Close };
        close.Click += (_, _) => ClosePanel();
        return new WrapPanel { Children = { first, close } };
    }

    private static bool IsMissingEndpoint(Exception error) => error is BellApiException { Status:
        HttpStatusCode.NotFound or HttpStatusCode.MethodNotAllowed or HttpStatusCode.NotImplemented };

    private static TextBlock Line(string? text = null) => new() { Text = text, FontSize = 12, Foreground = BellTheme.Muted, TextWrapping = TextWrapping.Wrap };

    private static Button PillButton() => new()
    {
        FontSize = 12,
        Padding = new Thickness(10, 4),
        CornerRadius = new CornerRadius(99),
        Background = BellTheme.Canvas,
        BorderBrush = BellTheme.Line,
        BorderThickness = new Thickness(1),
        Foreground = BellTheme.Ink,
    };
}
