using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using BellTeam.Core;

namespace BellTeam.App;

// Windows WPF machine seat control bar (symmetric with Apple ChatSeatControlBar and Linux/Android SeatControlBar):
// 2-axis modes (Plan / Standard + Turbo / Supervised), inline Model/Effort/Fast quick-switch, and live Seat Inspection + MCP status/reconnect.
public sealed class SeatControlBar : StackPanel
{
    private readonly Button planBtn = PillButton();
    private readonly Button runtimeBtn = PillButton();
    private readonly Button modelBtn = PillButton();
    private readonly Button inspectBtn = PillButton();
    private readonly TextBlock errorText = new() { FontSize = 11, Foreground = Brushes.Crimson, Visibility = Visibility.Collapsed, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 2, 0, 0) };
    private readonly Border panelHost = new() { Visibility = Visibility.Collapsed, Background = Brushes.White, BorderBrush = new SolidColorBrush(Color.FromRgb(0xE0, 0xDB, 0xE8)), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(12), Padding = new Thickness(12), Margin = new Thickness(0, 6, 0, 0) };
    // Saved modes as plain words where the seat cannot switch them (no button look, no standing explanation).
    private readonly TextBlock planText = StatusText(), runtimeText = StatusText();
    private readonly TextBlock capabilityText = new() { FontSize = 11, Foreground = Brushes.DimGray, TextWrapping = TextWrapping.Wrap, Visibility = Visibility.Collapsed };
    private readonly TextBlock receiptText = new() { FontSize = 11, TextWrapping = TextWrapping.Wrap };
    private readonly Button retryBtn = PillButton();
    private Workspace? workspace;
    private BellApi? api;
    private CancellationToken viewToken;
    private SeatCapabilitiesSnapshot? capabilities;
    private string? capabilityError;
    // one-send.machine.json: the capability read and the one mode change in flight.
    private readonly OneSend reading = new(), change = new();
    private bool readingCapabilities => reading.Sending;
    private (string Harness, bool Online)? seat;
    private int panelVersion;
    private string? botId;
    private bool busy => change.Sending;
    private string? activePanel;

    public SeatControlBar()
    {
        Orientation = Orientation.Vertical;
        Margin = new Thickness(0, 4, 0, 0);
        Visibility = Visibility.Collapsed;

        planBtn.Click += async (_, _) => await TogglePlanAsync();
        runtimeBtn.Click += async (_, _) => await ToggleRuntimeAsync();
        modelBtn.Click += async (_, _) => await TogglePanelAsync("model");
        inspectBtn.Click += async (_, _) => await TogglePanelAsync("inspect");

        var pills = new WrapPanel { Orientation = Orientation.Horizontal };
        foreach (var b in new FrameworkElement[] { planBtn, planText, runtimeBtn, runtimeText, modelBtn, inspectBtn })
        {
            b.Margin = new Thickness(0, 0, 6, 4);
            pills.Children.Add(b);
        }
        retryBtn.Content = AppStrings.SeatControlBar_SeatControlBar_1;
        retryBtn.Click += async (_, _) => await ReadCapabilitiesAsync();
        pills.Children.Add(retryBtn);
        Children.Add(pills);
        Children.Add(capabilityText);
        Children.Add(receiptText);
        Children.Add(errorText);
        Children.Add(panelHost);
    }

    public void Attach(Workspace? model, string? id)
    {
        var nextApi = id is null ? null : model?.Api;
        var nextToken = model?.ViewToken ?? CancellationToken.None;
        var changed = workspace != model || botId != id || api != nextApi || viewToken != nextToken;
        if (changed)
        {
            workspace = model;
            botId = id;
            api = nextApi;
            viewToken = nextToken;
            seat = null;
            capabilities = null;
            capabilityError = null;
            reading.End(); change.End();
            ClosePanel();
            receiptText.Text = "";
            ClearError();
        }
        var bot = CurrentBot();
        (string Harness, bool Online)? observed = bot is null ? null : (bot.Harness, bot.Online);
        if (seat != observed)
        {
            if (seat?.Harness != observed?.Harness || activePanel == "inspect") ClosePanel();
            seat = observed;
            capabilities = null;
            capabilityError = null;
            if (observed is not null) _ = ReadCapabilitiesAsync();
        }
        Refresh();
    }

    private bool Supports(string key) => capabilities?.Capabilities?.GetValueOrDefault(key)?.Status == "supported";

    private string? UnavailableLabel(string key, string label) => Supports(key) ? null
        : capabilities?.Capabilities?.GetValueOrDefault(key)?.Status == "unsupported" ? AppStrings.SeatControlBar_UnavailableLabel_1(label)
        : AppStrings.SeatControlBar_UnavailableLabel_2(label);

    private async Task ReadCapabilitiesAsync()
    {
        if (api is not { } current || botId is not { } id || readingCapabilities) return;
        var token = viewToken;
        var requestedSeat = seat;
        reading.Begin();
        capabilityError = null;
        Refresh();
        try
        {
            var result = await current.ReadSeatCapabilitiesAsync(id, token);
            if (token.IsCancellationRequested || seat != requestedSeat) return;
            capabilities = result.Snapshot;
            capabilityError = result.Status switch
            {
                SeatCapabilitiesReadStatus.RouteUnavailable => AppStrings.SeatControlBar_ReadCapabilitiesAsync_1,
                SeatCapabilitiesReadStatus.MemberMissing => AppStrings.SeatDetails_ShowResult_4,
                SeatCapabilitiesReadStatus.ObservationUnavailable when capabilities is null => AppStrings.SeatDetails_ShowResult_5,
                _ => null
            };
        }
        catch (Exception error)
        {
            if (token.IsCancellationRequested || seat != requestedSeat) return;
            capabilities = null;
            capabilityError = AppStrings.SeatControlBar_ReadCapabilitiesAsync_2(UserError.Text(error));
        }
        finally
        {
            if (!token.IsCancellationRequested)
            {
                reading.End();
                if (seat != requestedSeat) _ = ReadCapabilitiesAsync();
                Refresh();
            }
        }
    }

    private void Refresh()
    {
        var bot = CurrentBot();
        Visibility = bot is not null ? Visibility.Visible : Visibility.Collapsed;
        if (bot is null) return;

        var isPlan = bot.InteractionMode == "plan";
        var isSupervised = bot.RuntimeMode == "supervised";
        var planSupported = Harnesses.PlanSupported(bot.Harness);
        var modeAvailable = Supports("mode_selection");

        planBtn.Content = isPlan ? "Plan" : AppStrings.SeatControlBar_Refresh_1;
        planBtn.IsEnabled = !busy && !readingCapabilities && modeAvailable && planSupported;
        planBtn.BorderBrush = isPlan ? new SolidColorBrush(Color.FromRgb(0x61, 0x47, 0xD4)) : new SolidColorBrush(Color.FromRgb(0xE0, 0xDB, 0xE8));
        planBtn.ToolTip = AppStrings.SeatControlBar_Refresh_2;
        var planSwitchable = modeAvailable && planSupported;
        planBtn.Visibility = planSwitchable ? Visibility.Visible : Visibility.Collapsed;
        planText.Text = planBtn.Content as string; planText.ToolTip = planSupported ? null : AppStrings.SeatControlBar_Refresh_3(Harnesses.Label(bot.Harness));
        planText.Visibility = planSwitchable ? Visibility.Collapsed : Visibility.Visible;

        runtimeBtn.Content = isSupervised ? AppStrings.SeatControlBar_Refresh_4 : "Turbo";
        runtimeBtn.IsEnabled = !busy && !readingCapabilities && modeAvailable;
        runtimeBtn.BorderBrush = isSupervised ? Brushes.DarkOrange : new SolidColorBrush(Color.FromRgb(0xE0, 0xDB, 0xE8));
        runtimeBtn.ToolTip = AppStrings.SeatControlBar_Refresh_5;
        runtimeBtn.Visibility = modeAvailable ? Visibility.Visible : Visibility.Collapsed;
        runtimeText.Text = runtimeBtn.Content as string;
        runtimeText.Visibility = modeAvailable ? Visibility.Collapsed : Visibility.Visible;

        modelBtn.Content = ModelLabel(bot);
        // In fallback the pill is yellow and names the model the seat really runs on; the click still opens the configured-model picker.
        var fallback = bot.ActiveFallback is not null;
        modelBtn.Background = fallback ? Frozen(0xFF, 0xF3, 0xC4) : Brushes.White;
        modelBtn.BorderBrush = fallback ? Frozen(0xE0, 0xA8, 0x00) : new SolidColorBrush(Color.FromRgb(0xE0, 0xDB, 0xE8));
        modelBtn.Foreground = fallback ? Frozen(0x5A, 0x43, 0x00) : Brushes.Black;
        modelBtn.ToolTip = AppStrings.SeatControlBar_Refresh_7;
        modelBtn.IsEnabled = !busy;

        inspectBtn.Content = AppStrings.SeatControlBar_Refresh_8;
        inspectBtn.IsEnabled = !busy && !readingCapabilities;
        retryBtn.IsEnabled = !readingCapabilities;
        retryBtn.Visibility = capabilityError is not null ? Visibility.Visible : Visibility.Collapsed;
        // Only a failed read is worth a sentence; "cannot switch" is shown by the plain-text modes themselves.
        capabilityText.Text = capabilityError ?? "";
        capabilityText.Visibility = capabilityError is null ? Visibility.Collapsed : Visibility.Visible;
    }

    private void ClearError()
    {
        errorText.Text = "";
        errorText.Visibility = Visibility.Collapsed;
    }

    private void ShowError(Exception error)
    {
        errorText.Text = EditorText.Failure(error);
        errorText.Visibility = Visibility.Visible;
    }

    private void ClosePanel()
    {
        panelVersion++;
        activePanel = null;
        panelHost.Child = null;
        panelHost.Visibility = Visibility.Collapsed;
    }

    private HarnessList Harnesses => workspace?.Harnesses ?? HarnessList.Unanswered;

    private Bot? CurrentBot() => workspace is null || string.IsNullOrEmpty(botId)
        ? null
        : workspace.Bots.FirstOrDefault(b => b.Id == botId);

    private async Task TogglePlanAsync()
    {
        var bot = CurrentBot();
        if (bot is null || !Harnesses.PlanSupported(bot.Harness)) return;
        await SetModesAsync(bot, bot.InteractionMode == "plan" ? "default" : "plan", bot.RuntimeMode);
    }

    private async Task ToggleRuntimeAsync()
    {
        var bot = CurrentBot();
        if (bot is null) return;
        await SetModesAsync(bot, bot.InteractionMode, bot.RuntimeMode == "supervised" ? "turbo" : "supervised");
    }

    private async Task SetModesAsync(Bot bot, string interactionMode, string runtimeMode)
    {
        if (workspace is not { } model || api is not { } current || !Supports("mode_selection") || readingCapabilities || busy) return;
        var token = viewToken;
        change.Begin();
        receiptText.Text = "";
        ClearError();
        Refresh();
        try
        {
            var result = await current.SetSeatModesAsync(bot.Id, interactionMode, runtimeMode, token);
            if (token.IsCancellationRequested) return;
            if (!result.Ok) throw new BellApiException(AppStrings.SeatControlBar_SetModesAsync_1);
            receiptText.Text = result.AppliedLive
                ? AppStrings.SeatControlBar_SetModesAsync_2
                : AppStrings.SeatControlBar_SetModesAsync_3;
            if (activePanel == "inspect") ClosePanel();
            await model.RefreshAsync();
        }
        catch (Exception error) when (!token.IsCancellationRequested) { ShowError(error); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        finally
        {
            if (!token.IsCancellationRequested)
            {
                change.End();
                Refresh();
            }
        }
    }

    private async Task TogglePanelAsync(string panel)
    {
        var wasOpen = activePanel == panel;
        ClosePanel();
        if (wasOpen) return;
        ClearError();
        activePanel = panel;
        panelHost.Visibility = Visibility.Visible;
        if (panel == "model") await RenderModelPanelAsync();
        else await RenderInspectPanelAsync();
    }

    private async Task RenderModelPanelAsync()
    {
        if (CurrentBot() is not { } bot || workspace is not { } model || api is not { } current) return;
        var version = panelVersion;
        var token = viewToken;
        panelHost.Child = new TextBlock { Text = EditorText.LoadingModels, Foreground = SettingsUi.Muted, FontSize = 12 };
        try
        {
            var catalog = await current.GetAsync<ModelsResponse>("/api/models", token);
            if (version != panelVersion || token.IsCancellationRequested) return;

            var selection = new ModelSelection(bot.Harness, bot.Model, bot.ReasoningEffort);
            selection.SetCatalog(catalog.Models);
            catalog.Models.TryGetValue(bot.Harness, out var harnessCatalog);
            var models = new List<FormOption> { new("", EffortText.Label("")) };
            models.AddRange((harnessCatalog?.Models ?? []).Select(item => new FormOption(item.Id, item.Label)));
            if (models.All(item => item.Id != bot.Model)) models.Add(new(bot.Model, AppStrings.MemberEditors_ModelPicker_1(bot.Model)));

            var modelCombo = new ComboBox { ItemsSource = models, DisplayMemberPath = "Label", SelectedValuePath = "Id", SelectedValue = selection.Model, MinWidth = 180, Margin = new Thickness(0, 0, 8, 4), IsEnabled = harnessCatalog?.Error is null };
            var effortCombo = new ComboBox { DisplayMemberPath = "Label", SelectedValuePath = "Id", MinWidth = 120, Margin = new Thickness(0, 0, 8, 4), IsEnabled = modelCombo.IsEnabled };
            var fastCheck = new CheckBox { Content = AppStrings.MemberEditors_fastRowParts_1, IsChecked = bot.FastMode, VerticalAlignment = VerticalAlignment.Center };
            var fastReason = new TextBlock { Foreground = Brushes.DimGray, TextWrapping = TextWrapping.Wrap };
            void UpdateFast()
            {
                var reason = selection.FastUnavailableReason;
                fastCheck.IsEnabled = fastCheck.IsChecked == true || reason is null;
                fastReason.Text = reason ?? "";
            }
            void FillEfforts()
            {
                var options = selection.Efforts.Prepend("").Distinct().Select(effort => new FormOption(effort, EffortText.Label(effort))).ToList();
                if (options.All(option => option.Id != selection.Effort))
                    options.Add(new(selection.Effort, AppStrings.MemberEditors_ModelPicker_1(selection.Effort)));
                effortCombo.ItemsSource = options;
                effortCombo.SelectedValue = selection.Effort;
                UpdateFast();
            }
            FillEfforts();
            modelCombo.SelectionChanged += (_, _) =>
            {
                selection.Effort = effortCombo.SelectedValue as string ?? "";
                selection.SelectModel(modelCombo.SelectedValue as string ?? "");
                FillEfforts();
            };
            fastCheck.Checked += (_, _) => UpdateFast();
            fastCheck.Unchecked += (_, _) => UpdateFast();

            var saveBtn = new Button { Content = AppStrings.EditorForm_SaveLabel_1, Padding = new Thickness(12, 4, 12, 4), Margin = new Thickness(0, 0, 8, 0) };
            var closeBtn = new Button { Content = AppStrings.ApprovalsWindow_NotUsable_1, Padding = new Thickness(10, 4, 10, 4) };
            closeBtn.Click += (_, _) => ClosePanel();
            saveBtn.Click += async (_, _) =>
            {
                saveBtn.IsEnabled = false;
                ClearError();
                receiptText.Text = "";
                try
                {
                    await current.PatchBotModelAsync(bot.Id, selection.Model, effortCombo.SelectedValue as string ?? "", fastCheck.IsChecked == true, bot.FastMode, token);
                    if (token.IsCancellationRequested) return;
                    receiptText.Text = AppStrings.SeatControlBar_RenderModelPanelAsync_4;
                    if (version == panelVersion) ClosePanel();
                    await model.RefreshAsync();
                }
                catch (Exception error) when (!token.IsCancellationRequested) { ShowError(error); }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { }
                finally { saveBtn.IsEnabled = true; }
            };

            var content = new StackPanel();
            content.Children.Add(new TextBlock { Text = AppStrings.SeatControlBar_RenderModelPanelAsync_5(bot.DisplayName), FontWeight = FontWeights.SemiBold, FontSize = 13, Margin = new Thickness(0, 0, 0, 6) });
            var row = new WrapPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 8) };
            row.Children.Add(modelCombo);
            row.Children.Add(effortCombo);
            row.Children.Add(fastCheck);
            content.Children.Add(row);
            content.Children.Add(fastReason);
            var buttons = new StackPanel { Orientation = Orientation.Horizontal };
            buttons.Children.Add(saveBtn);
            buttons.Children.Add(closeBtn);
            content.Children.Add(buttons);
            panelHost.Child = content;
        }
        catch (Exception error) when (!token.IsCancellationRequested)
        {
            if (version == panelVersion) panelHost.Child = new TextBlock { Text = UserError.Text(error), Foreground = Brushes.Crimson, TextWrapping = TextWrapping.Wrap };
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    private async Task RenderInspectPanelAsync()
    {
        if (CurrentBot() is not { } bot || api is not { } current) return;
        var token = viewToken;
        var version = ++panelVersion;
        panelHost.Child = new TextBlock { Text = AppStrings.SeatControlBar_RenderInspectPanelAsync_1, Foreground = SettingsUi.Muted, FontSize = 12 };
        try
        {
            await ReadCapabilitiesAsync();
            if (version != panelVersion || token.IsCancellationRequested) return;

            SeatInspectionSnapshot? info = null;
            string? inspectionError = null;
            if (Supports("inspection"))
            {
                try { info = await current.GetSeatInspectionAsync(bot.Id, token); }
                catch (Exception error) when (!token.IsCancellationRequested) { inspectionError = UserError.Text(error); }
            }
            if (version != panelVersion || token.IsCancellationRequested) return;

            bot = CurrentBot() ?? bot;
            var content = new StackPanel();
            content.Children.Add(new TextBlock { Text = AppStrings.SeatControlBar_RenderInspectPanelAsync_2(bot.DisplayName), FontWeight = FontWeights.SemiBold, FontSize = 13, Margin = new Thickness(0, 0, 0, 4) });
            if (capabilities is { } snapshot) AddCapabilityDetails(content, snapshot);
            else if (capabilityError is { } message) content.Children.Add(DetailLine(message));
            if (inspectionError is not null) content.Children.Add(DetailLine(inspectionError));
            var effectiveModel = info?.Effective?.Model ?? AppStrings.LatticeReminders_value_1;
            var effectiveEffort = info?.Effective?.Effort is { } effort ? EffortText.Label(effort) : AppStrings.LatticeReminders_value_1;
            var effectiveMode = info?.Effective?.Mode ?? AppStrings.LatticeReminders_value_1;
            var effectiveApproval = info?.Effective?.AutoApprove switch { true => AppStrings.SeatControlBar_RenderInspectPanelAsync_6, false => AppStrings.SeatControlBar_Refresh_4, null => AppStrings.LatticeReminders_value_1 };
            content.Children.Add(new TextBlock { Text = AppStrings.SeatControlBar_RenderInspectPanelAsync_10(info?.Harness ?? bot.Harness, info?.State ?? AppStrings.LatticeReminders_value_1), FontSize = 12 });
            content.Children.Add(new TextBlock { Text = AppStrings.SeatControlBar_RenderInspectPanelAsync_14((bot.Model.Length == 0 ? AppStrings.SeatControlBar_RenderInspectPanelAsync_11 : bot.Model), EffortText.Label(bot.ReasoningEffort), (bot.FastMode ? AppStrings.SeatControlBar_RenderInspectPanelAsync_12 : AppStrings.SeatControlBar_RenderInspectPanelAsync_13)), FontSize = 12, TextWrapping = TextWrapping.Wrap });
            content.Children.Add(new TextBlock { Text = AppStrings.SeatControlBar_RenderInspectPanelAsync_17(((info?.InteractionMode ?? bot.InteractionMode) == "plan" ? "Plan" : AppStrings.SeatControlBar_Refresh_1), ((info?.RuntimeMode ?? bot.RuntimeMode) == "supervised" ? AppStrings.SeatControlBar_Refresh_4 : "Turbo")), FontSize = 12 });
            content.Children.Add(new TextBlock { Text = AppStrings.SeatControlBar_RenderInspectPanelAsync_18(effectiveModel, effectiveEffort, effectiveMode, effectiveApproval), FontSize = 12, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 4) });
            if (info?.McpServers is { Length: > 0 } servers)
            {
                content.Children.Add(new TextBlock { Text = AppStrings.SeatControlBar_RenderInspectPanelAsync_19, FontWeight = FontWeights.SemiBold, FontSize = 12, Margin = new Thickness(0, 4, 0, 2) });
                foreach (var server in servers)
                {
                    var mcpRow = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 4) };
                    mcpRow.Children.Add(new TextBlock { Text = $"{server.DisplayName} ({server.Status ?? "unknown"})", FontSize = 12, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 8, 0) });
                    if (info?.Harness == "claude-machine")
                    {
                        var name = server.DisplayName;
                        var reconnect = new Button { Content = AppStrings.MainWindow_Content_1, FontSize = 11, Padding = new Thickness(8, 2, 8, 2) };
                        reconnect.IsEnabled = Supports("mcp_controls");
                        if (!reconnect.IsEnabled) reconnect.ToolTip = UnavailableLabel("mcp_controls", AppStrings.SeatControlBar_RenderInspectPanelAsync_21);
                        reconnect.Click += async (_, _) =>
                        {
                            reconnect.IsEnabled = false;
                            ClearError();
                            try
                            {
                                await current.ReconnectSeatMcpAsync(bot.Id, name, token);
                                if (!token.IsCancellationRequested && version == panelVersion) await RenderInspectPanelAsync();
                            }
                            catch (Exception error) when (!token.IsCancellationRequested) { ShowError(error); }
                            catch (OperationCanceledException) when (token.IsCancellationRequested) { }
                            finally { reconnect.IsEnabled = Supports("mcp_controls"); }
                        };
                        mcpRow.Children.Add(reconnect);
                    }
                    content.Children.Add(mcpRow);
                }
            }

            var actions = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 4, 0, 0) };
            var refreshBtn = new Button { Content = AppStrings.SeatControlBar_RenderInspectPanelAsync_22, Padding = new Thickness(10, 4, 10, 4), Margin = new Thickness(0, 0, 8, 0) };
            refreshBtn.Click += async (_, _) => await RenderInspectPanelAsync();
            var closeBtn = new Button { Content = AppStrings.ApprovalsWindow_NotUsable_1, Padding = new Thickness(10, 4, 10, 4) };
            closeBtn.Click += (_, _) => ClosePanel();
            actions.Children.Add(refreshBtn);
            actions.Children.Add(closeBtn);
            content.Children.Add(actions);
            panelHost.Child = content;
        }
        catch (Exception error) when (!token.IsCancellationRequested)
        {
            if (version == panelVersion) panelHost.Child = new TextBlock { Text = UserError.Text(error), Foreground = Brushes.Crimson, FontSize = 12, TextWrapping = TextWrapping.Wrap };
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    private static void AddCapabilityDetails(StackPanel content, SeatCapabilitiesSnapshot snapshot)
    {
        var liveness = (snapshot.Seat?.TemporaryAvailability, snapshot.Seat?.State) switch
        {
            ("available", "busy") => AppStrings.SeatDetails_Busy,
            ("available", "blocked") => AppStrings.SeatDetails_Liveness_2,
            ("available", _) => AppStrings.SeatDetails_Liveness_3,
            ("temporarily_unavailable", "hibernated") => AppStrings.SeatDetails_Hibernated,
            ("temporarily_unavailable", _) => AppStrings.SeatDetails_Liveness_5,
            _ => AppStrings.SeatDetails_Liveness_6
        };
        content.Children.Add(DetailLine($"{AppStrings.SeatDetails_ShowResult_1} · {liveness}"));
        content.Children.Add(DetailLine(AppStrings.SeatDetails_ShowResult_2));
        (string Key, string Name)[] operations =
        [
            ("stream_read", AppStrings.SeatDetails_OperationLabels_1),
            ("approval_inspect_respond", AppStrings.SeatDetails_OperationLabels_2),
            ("stream_answer", AppStrings.SeatDetails_OperationLabels_3),
            ("mode_selection", AppStrings.SeatDetails_OperationLabels_4),
            ("inspection", AppStrings.SeatDetails_OperationLabels_5),
            ("compact", AppStrings.SeatDetails_OperationLabels_6),
            ("review", AppStrings.SeatDetails_OperationLabels_7),
            ("mcp_controls", AppStrings.SeatDetails_OperationLabels_8),
            ("revert", AppStrings.SeatDetails_OperationLabels_9)
        ];
        var rows = new WrapPanel { Margin = new Thickness(0, 0, 0, 6) };
        foreach (var (key, name) in operations)
        {
            var status = snapshot.Capabilities?.GetValueOrDefault(key)?.Status switch
            {
                "supported" => AppStrings.SeatDetails_Status_1,
                "unsupported" => AppStrings.SeatDetails_Status_2,
                _ => AppStrings.SeatDetails_Liveness_6
            };
            rows.Children.Add(DetailLine($"{name} · {status}", new Thickness(0, 0, 12, 2)));
        }
        content.Children.Add(rows);
    }

    private static TextBlock DetailLine(string value, Thickness margin = default) => new()
        { Text = value, FontSize = 12, Foreground = Brushes.DimGray, TextWrapping = TextWrapping.Wrap, Margin = margin };

    private static TextBlock StatusText() => new() { FontSize = 12, Foreground = Brushes.DimGray, VerticalAlignment = VerticalAlignment.Center };
    private static SolidColorBrush Frozen(byte r, byte g, byte b) { var brush = new SolidColorBrush(Color.FromRgb(r, g, b)); brush.Freeze(); return brush; }

    /// <summary>The bottom model pill's text: the fallback model and effort while the seat is in fallback, else the configured model, effort and fast mark.</summary>
    public static string ModelLabel(Bot bot)
    {
        var model = ModelPill.Name(bot); var effort = bot.ActiveFallback is { } fallback ? fallback.ReasoningEffort : bot.ReasoningEffort;
        var label = string.IsNullOrEmpty(model) ? AppStrings.SeatControlBar_Refresh_6 : model;
        if (!string.IsNullOrEmpty(effort)) label += $" · {EffortText.Label(effort)}";
        if (bot.ActiveFallback is null && bot.FastMode) label += " ⚡";
        return label;
    }

    private static Button PillButton() => new()
    {
        FontSize = 12,
        Padding = new Thickness(10, 3, 10, 3),
        Background = Brushes.White,
        BorderBrush = new SolidColorBrush(Color.FromRgb(0xE0, 0xDB, 0xE8)),
        BorderThickness = new Thickness(1),
    };
}
