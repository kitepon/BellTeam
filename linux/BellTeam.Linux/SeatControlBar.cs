using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

// Cross-platform Avalonia machine seat control bar (shared by Linux Desktop and Android Mobile):
// 2-axis modes (Plan / Standard + Turbo / Supervised), inline Model/Effort/Fast quick-switch, and live Seat Inspection + MCP status/reconnect.
public sealed class SeatControlBar : StackPanel
{
    private readonly Button planBtn = PillButton();
    private readonly Button runtimeBtn = PillButton();
    private readonly Button modelBtn = PillButton();
    private readonly Button inspectBtn = PillButton();
    private readonly TextBlock errorText = new() { FontSize = 11, Foreground = Brushes.Crimson, IsVisible = false, TextWrapping = TextWrapping.Wrap };
    private readonly Border panelHost = new() { IsVisible = false, Background = BellTheme.Canvas, BorderBrush = BellTheme.Line, BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(12), Padding = new Thickness(12), Margin = new Thickness(0, 6, 0, 0) };
    private LinuxWorkspace? workspace;
    private string? botId;
    private bool busy;
    private string? activePanel; // "model" | "inspect" | null

    public SeatControlBar()
    {
        Orientation = Orientation.Vertical;
        Margin = new Thickness(0, 0, 0, 6);
        IsVisible = false;

        planBtn.Click += async (_, _) => await TogglePlanAsync();
        runtimeBtn.Click += async (_, _) => await ToggleRuntimeAsync();
        modelBtn.Click += async (_, _) => await TogglePanelAsync("model");
        inspectBtn.Click += async (_, _) => await TogglePanelAsync("inspect");

        var pills = new WrapPanel { Orientation = Orientation.Horizontal };
        foreach (var b in new[] { planBtn, runtimeBtn, modelBtn, inspectBtn })
        {
            b.Margin = new Thickness(0, 0, 6, 4);
            pills.Children.Add(b);
        }
        Children.Add(pills);
        Children.Add(errorText);
        Children.Add(panelHost);
    }

    public void Attach(LinuxWorkspace? model, string? id)
    {
        workspace = model;
        if (botId != id)
        {
            botId = id;
            activePanel = null;
            panelHost.IsVisible = false;
            errorText.IsVisible = false;
        }
        Refresh();
    }

    public void Refresh()
    {
        var bot = CurrentBot();
        IsVisible = bot is not null;
        if (bot is null) return;

        var isPlan = bot.InteractionMode == "plan";
        var isSupervised = bot.RuntimeMode == "supervised";
        var planSupported = SeatControlApi.PlanSupported(bot.Harness);

        planBtn.Content = isPlan ? "Plan" : "標準";
        planBtn.IsEnabled = !busy && planSupported;
        planBtn.BorderBrush = isPlan ? BellTheme.Violet : BellTheme.Line;
        planBtn.Foreground = !planSupported ? BellTheme.Muted : (isPlan ? BellTheme.Violet : BellTheme.Ink);
        ToolTip.SetTip(planBtn, planSupported ? "Planモードを切り替え" : "GrokはPlanモードに未対応です");

        runtimeBtn.Content = isSupervised ? "確認あり" : "Turbo";
        runtimeBtn.IsEnabled = !busy;
        runtimeBtn.BorderBrush = isSupervised ? Brushes.DarkOrange : BellTheme.Line;
        runtimeBtn.Foreground = isSupervised ? Brushes.DarkOrange : BellTheme.Ink;

        var modelLabel = string.IsNullOrEmpty(bot.Model) ? "既定モデル" : bot.Model;
        if (!string.IsNullOrEmpty(bot.ReasoningEffort)) modelLabel += $" · {bot.ReasoningEffort}";
        if (bot.FastMode) modelLabel += " ⚡";
        modelBtn.Content = modelLabel;
        modelBtn.IsEnabled = !busy;

        inspectBtn.Content = "席の状態";
        inspectBtn.IsEnabled = !busy;
    }

    private Bot? CurrentBot() => workspace is null || string.IsNullOrEmpty(botId)
        ? null
        : workspace.Bots.FirstOrDefault(b => b.Id == botId);

    private async Task TogglePlanAsync()
    {
        var bot = CurrentBot();
        if (bot is null || workspace?.Api is null || !SeatControlApi.PlanSupported(bot.Harness)) return;
        await SetModesAsync(bot, bot.InteractionMode == "plan" ? "default" : "plan", bot.RuntimeMode);
    }

    private async Task ToggleRuntimeAsync()
    {
        var bot = CurrentBot();
        if (bot is null || workspace?.Api is null) return;
        await SetModesAsync(bot, bot.InteractionMode, bot.RuntimeMode == "supervised" ? "turbo" : "supervised");
    }

    private async Task SetModesAsync(Bot bot, string interactionMode, string runtimeMode)
    {
        if (workspace?.Api is null) return;
        busy = true;
        errorText.IsVisible = false;
        Refresh();
        try
        {
            await workspace.Api.SetSeatModesAsync(bot.Id, interactionMode, runtimeMode);
            await workspace.RefreshAsync();
        }
        catch (Exception ex)
        {
            errorText.Text = ex.Message;
            errorText.IsVisible = true;
        }
        finally
        {
            busy = false;
            Refresh();
        }
    }

    private async Task TogglePanelAsync(string panel)
    {
        if (activePanel == panel)
        {
            activePanel = null;
            panelHost.IsVisible = false;
            return;
        }
        activePanel = panel;
        panelHost.IsVisible = true;
        if (panel == "model") await RenderModelPanelAsync();
        else await RenderInspectPanelAsync();
    }

    private async Task RenderModelPanelAsync()
    {
        var bot = CurrentBot();
        if (bot is null || workspace?.Api is null) return;
        panelHost.Child = new TextBlock { Text = "モデル一覧を読み込み中…", Foreground = BellTheme.Muted, FontSize = 12 };
        try
        {
            var catalog = await workspace.Api.GetAsync<ModelsResponse>("/api/models");
            catalog.Models.TryGetValue(bot.Harness, out var harnessCatalog);
            var models = new List<FormOption> { new("", "CLIの既定") };
            if (harnessCatalog?.Models is not null)
                models.AddRange(harnessCatalog.Models.Select(m => new FormOption(m.Id, m.Label)));
            if (!string.IsNullOrEmpty(bot.Model) && models.All(m => m.Id != bot.Model))
                models.Add(new FormOption(bot.Model, bot.Model));

            var modelCombo = new ComboBox { ItemsSource = models, SelectedItem = models.FirstOrDefault(m => m.Id == bot.Model) ?? models[0], MinWidth = 180 };
            var effortCombo = new ComboBox { MinWidth = 120 };
            void FillEfforts()
            {
                var selectedId = (modelCombo.SelectedItem as FormOption)?.Id ?? "";
                var item = harnessCatalog?.Models?.FirstOrDefault(m => m.Id == selectedId)
                    ?? harnessCatalog?.Models?.FirstOrDefault(m => m.Id == harnessCatalog.DefaultModel);
                var efforts = new List<FormOption> { new("", "CLIの既定") };
                var list = item?.Efforts ?? harnessCatalog?.Efforts ?? [];
                efforts.AddRange(list.Select(e => new FormOption(e, e)));
                if (!string.IsNullOrEmpty(bot.ReasoningEffort) && efforts.All(e => e.Id != bot.ReasoningEffort))
                    efforts.Add(new FormOption(bot.ReasoningEffort, bot.ReasoningEffort));
                effortCombo.ItemsSource = efforts;
                effortCombo.SelectedItem = efforts.FirstOrDefault(e => e.Id == bot.ReasoningEffort) ?? efforts[0];
            }
            FillEfforts();
            modelCombo.SelectionChanged += (_, _) => FillEfforts();

            var fastCheck = new CheckBox { Content = "ファストモード", IsChecked = bot.FastMode };
            var saveBtn = new Button { Content = "保存して反映", Background = BellTheme.Violet, Foreground = Brushes.White, CornerRadius = new CornerRadius(8), Padding = new Thickness(12, 5) };
            var closeBtn = new Button { Content = "閉じる", CornerRadius = new CornerRadius(8), Padding = new Thickness(10, 5) };
            closeBtn.Click += (_, _) => { activePanel = null; panelHost.IsVisible = false; };
            saveBtn.Click += async (_, _) =>
            {
                var selectedModel = (modelCombo.SelectedItem as FormOption)?.Id ?? "";
                var selectedEffort = (effortCombo.SelectedItem as FormOption)?.Id ?? "";
                var fast = fastCheck.IsChecked == true;
                saveBtn.IsEnabled = false;
                try
                {
                    await workspace.Api.PatchBotModelAsync(bot.Id, selectedModel, selectedEffort, fast, bot.FastMode);
                    await workspace.RefreshAsync();
                    activePanel = null;
                    panelHost.IsVisible = false;
                    Refresh();
                }
                catch (Exception ex)
                {
                    errorText.Text = ex.Message;
                    errorText.IsVisible = true;
                }
                finally { saveBtn.IsEnabled = true; }
            };

            var content = new StackPanel { Spacing = 8 };
            content.Children.Add(new TextBlock { Text = $"{bot.DisplayName} のモデル設定", FontWeight = FontWeight.SemiBold, FontSize = 13, Foreground = BellTheme.Ink });
            var row = new WrapPanel { Orientation = Orientation.Horizontal };
            modelCombo.Margin = new Thickness(0, 0, 8, 4);
            effortCombo.Margin = new Thickness(0, 0, 8, 4);
            row.Children.Add(modelCombo);
            row.Children.Add(effortCombo);
            row.Children.Add(fastCheck);
            content.Children.Add(row);
            content.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Children = { saveBtn, closeBtn } });
            panelHost.Child = content;
        }
        catch (Exception ex)
        {
            panelHost.Child = new TextBlock { Text = ex.Message, Foreground = Brushes.Crimson, FontSize = 12, TextWrapping = TextWrapping.Wrap };
        }
    }

    private async Task RenderInspectPanelAsync()
    {
        var bot = CurrentBot();
        if (bot is null || workspace?.Api is null) return;
        panelHost.Child = new TextBlock { Text = "席の状態を取得中…", Foreground = BellTheme.Muted, FontSize = 12 };
        try
        {
            var info = await workspace.Api.GetSeatInspectionAsync(bot.Id);
            SeatCapabilitiesSnapshot? caps = null;
            try { caps = await workspace.Api.GetSeatCapabilitiesAsync(bot.Id); } catch { /* optional */ }
            var content = new StackPanel { Spacing = 6 };
            content.Children.Add(new TextBlock { Text = $"{bot.DisplayName} の席の状態", FontWeight = FontWeight.SemiBold, FontSize = 13, Foreground = BellTheme.Ink });
            var effectiveModel = info.Effective?.Model ?? (string.IsNullOrEmpty(bot.Model) ? "既定" : bot.Model);
            var effectiveEffort = info.Effective?.Effort ?? (string.IsNullOrEmpty(bot.ReasoningEffort) ? "既定" : bot.ReasoningEffort);
            content.Children.Add(new TextBlock { Text = $"ハーネス: {info.Harness ?? bot.Harness} / 状態: {info.State ?? "unknown"}", FontSize = 12, Foreground = BellTheme.Ink });
            content.Children.Add(new TextBlock { Text = $"実効モデル: {effectiveModel} / エフォート: {effectiveEffort}", FontSize = 12, Foreground = BellTheme.Ink });
            content.Children.Add(new TextBlock { Text = $"モード: {(info.InteractionMode == "plan" ? "Plan" : "標準")} · {(info.RuntimeMode == "supervised" ? "確認あり" : "Turbo")}", FontSize = 12, Foreground = BellTheme.Ink });
            var capLines = SeatControlApi.CapabilityLines(caps);
            if (capLines.Length > 0)
            {
                content.Children.Add(new TextBlock { Text = string.Join("  ", capLines), FontSize = 11, Foreground = BellTheme.Muted, TextWrapping = TextWrapping.Wrap });
            }

            if (info.McpServers is { Length: > 0 })
            {
                content.Children.Add(new TextBlock { Text = "席ローカル MCP", FontWeight = FontWeight.SemiBold, FontSize = 12, Foreground = BellTheme.Ink, Margin = new Thickness(0, 4, 0, 0) });
                foreach (var server in info.McpServers)
                {
                    var mcpRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
                    mcpRow.Children.Add(new TextBlock { Text = $"{server.DisplayName} ({server.Status ?? "unknown"})", FontSize = 12, VerticalAlignment = VerticalAlignment.Center });
                    if (info.Harness == "claude-machine")
                    {
                        var name = server.DisplayName;
                        var reconnect = new Button { Content = "再接続", FontSize = 11, Padding = new Thickness(8, 2), CornerRadius = new CornerRadius(6) };
                        reconnect.Click += async (_, _) =>
                        {
                            reconnect.IsEnabled = false;
                            try { await workspace.Api.ReconnectSeatMcpAsync(bot.Id, name); await RenderInspectPanelAsync(); }
                            catch (Exception ex) { errorText.Text = ex.Message; errorText.IsVisible = true; }
                            finally { reconnect.IsEnabled = true; }
                        };
                        mcpRow.Children.Add(reconnect);
                    }
                    content.Children.Add(mcpRow);
                }
            }

            var refreshBtn = new Button { Content = "更新", CornerRadius = new CornerRadius(8), Padding = new Thickness(10, 4) };
            refreshBtn.Click += async (_, _) => await RenderInspectPanelAsync();
            var closeBtn = new Button { Content = "閉じる", CornerRadius = new CornerRadius(8), Padding = new Thickness(10, 4) };
            closeBtn.Click += (_, _) => { activePanel = null; panelHost.IsVisible = false; };
            content.Children.Add(new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Children = { refreshBtn, closeBtn } });
            panelHost.Child = content;
        }
        catch (Exception ex)
        {
            panelHost.Child = new TextBlock { Text = ex.Message, Foreground = Brushes.Crimson, FontSize = 12, TextWrapping = TextWrapping.Wrap };
        }
    }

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
