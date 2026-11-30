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
    private Workspace? workspace;
    private string? botId;
    private bool busy;
    private string? activePanel;

    public SeatControlBar()
    {
        Orientation = Orientation.Vertical;
        Margin = new Thickness(0, 0, 0, 6);
        Visibility = Visibility.Collapsed;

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

    public void Attach(Workspace? model, string? id)
    {
        workspace = model;
        if (botId != id)
        {
            botId = id;
            activePanel = null;
            panelHost.Visibility = Visibility.Collapsed;
            errorText.Visibility = Visibility.Collapsed;
        }
        Refresh();
    }

    public void Refresh()
    {
        var bot = CurrentBot();
        Visibility = bot is not null ? Visibility.Visible : Visibility.Collapsed;
        if (bot is null) return;

        var isPlan = bot.InteractionMode == "plan";
        var isSupervised = bot.RuntimeMode == "supervised";
        var planSupported = SeatControlApi.PlanSupported(bot.Harness);

        planBtn.Content = isPlan ? "Plan" : "標準";
        planBtn.IsEnabled = !busy && planSupported;
        planBtn.BorderBrush = isPlan ? new SolidColorBrush(Color.FromRgb(0x61, 0x47, 0xD4)) : new SolidColorBrush(Color.FromRgb(0xE0, 0xDB, 0xE8));
        planBtn.Foreground = !planSupported ? Brushes.Gray : (isPlan ? new SolidColorBrush(Color.FromRgb(0x61, 0x47, 0xD4)) : Brushes.Black);
        planBtn.ToolTip = planSupported ? "Planモードを切り替え" : "GrokはPlanモードに未対応です";

        runtimeBtn.Content = isSupervised ? "確認あり" : "Turbo";
        runtimeBtn.IsEnabled = !busy;
        runtimeBtn.BorderBrush = isSupervised ? Brushes.DarkOrange : new SolidColorBrush(Color.FromRgb(0xE0, 0xDB, 0xE8));
        runtimeBtn.Foreground = isSupervised ? Brushes.DarkOrange : Brushes.Black;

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
        errorText.Visibility = Visibility.Collapsed;
        Refresh();
        try
        {
            await workspace.Api.SetSeatModesAsync(bot.Id, interactionMode, runtimeMode);
            await workspace.RefreshAsync();
        }
        catch (Exception ex)
        {
            errorText.Text = ex.Message;
            errorText.Visibility = Visibility.Visible;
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
            panelHost.Visibility = Visibility.Collapsed;
            return;
        }
        activePanel = panel;
        panelHost.Visibility = Visibility.Visible;
        if (panel == "model") await RenderModelPanelAsync();
        else await RenderInspectPanelAsync();
    }

    private async Task RenderModelPanelAsync()
    {
        var bot = CurrentBot();
        if (bot is null || workspace?.Api is null) return;
        panelHost.Child = new TextBlock { Text = "モデル一覧を読み込み中…", Foreground = Brushes.Gray, FontSize = 12 };
        try
        {
            var catalog = await workspace.Api.GetAsync<ModelsResponse>("/api/models");
            catalog.Models.TryGetValue(bot.Harness, out var harnessCatalog);
            var models = new List<FormOption> { new("", "CLIの既定") };
            if (harnessCatalog?.Models is not null)
                models.AddRange(harnessCatalog.Models.Select(m => new FormOption(m.Id, m.Label)));
            if (!string.IsNullOrEmpty(bot.Model) && models.All(m => m.Id != bot.Model))
                models.Add(new FormOption(bot.Model, bot.Model));

            var modelCombo = new ComboBox { ItemsSource = models, DisplayMemberPath = "Label", SelectedValuePath = "Id", SelectedValue = bot.Model, MinWidth = 180, Margin = new Thickness(0, 0, 8, 4) };
            var effortCombo = new ComboBox { DisplayMemberPath = "Label", SelectedValuePath = "Id", MinWidth = 120, Margin = new Thickness(0, 0, 8, 4) };
            void FillEfforts()
            {
                var selectedId = modelCombo.SelectedValue as string ?? "";
                var item = harnessCatalog?.Models?.FirstOrDefault(m => m.Id == selectedId)
                    ?? harnessCatalog?.Models?.FirstOrDefault(m => m.Id == harnessCatalog.DefaultModel);
                var efforts = new List<FormOption> { new("", "CLIの既定") };
                var list = item?.Efforts ?? harnessCatalog?.Efforts ?? [];
                efforts.AddRange(list.Select(e => new FormOption(e, e)));
                if (!string.IsNullOrEmpty(bot.ReasoningEffort) && efforts.All(e => e.Id != bot.ReasoningEffort))
                    efforts.Add(new FormOption(bot.ReasoningEffort, bot.ReasoningEffort));
                effortCombo.ItemsSource = efforts;
                effortCombo.SelectedValue = bot.ReasoningEffort;
            }
            FillEfforts();
            modelCombo.SelectionChanged += (_, _) => FillEfforts();

            var fastCheck = new CheckBox { Content = "ファストモード", IsChecked = bot.FastMode, VerticalAlignment = VerticalAlignment.Center };
            var saveBtn = new Button { Content = "保存して反映", Padding = new Thickness(12, 4, 12, 4), Margin = new Thickness(0, 0, 8, 0) };
            var closeBtn = new Button { Content = "閉じる", Padding = new Thickness(10, 4, 10, 4) };
            closeBtn.Click += (_, _) => { activePanel = null; panelHost.Visibility = Visibility.Collapsed; };
            saveBtn.Click += async (_, _) =>
            {
                var selectedModel = modelCombo.SelectedValue as string ?? "";
                var selectedEffort = effortCombo.SelectedValue as string ?? "";
                var fast = fastCheck.IsChecked == true;
                saveBtn.IsEnabled = false;
                try
                {
                    await workspace.Api.PatchBotModelAsync(bot.Id, selectedModel, selectedEffort, fast, bot.FastMode);
                    await workspace.RefreshAsync();
                    activePanel = null;
                    panelHost.Visibility = Visibility.Collapsed;
                    Refresh();
                }
                catch (Exception ex)
                {
                    errorText.Text = ex.Message;
                    errorText.Visibility = Visibility.Visible;
                }
                finally { saveBtn.IsEnabled = true; }
            };

            var content = new StackPanel();
            content.Children.Add(new TextBlock { Text = $"{bot.DisplayName} のモデル設定", FontWeight = FontWeights.SemiBold, FontSize = 13, Margin = new Thickness(0, 0, 0, 6) });
            var row = new WrapPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 8) };
            row.Children.Add(modelCombo);
            row.Children.Add(effortCombo);
            row.Children.Add(fastCheck);
            content.Children.Add(row);
            var buttons = new StackPanel { Orientation = Orientation.Horizontal };
            buttons.Children.Add(saveBtn);
            buttons.Children.Add(closeBtn);
            content.Children.Add(buttons);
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
        panelHost.Child = new TextBlock { Text = "席の状態を取得中…", Foreground = Brushes.Gray, FontSize = 12 };
        try
        {
            var info = await workspace.Api.GetSeatInspectionAsync(bot.Id);
            SeatCapabilitiesSnapshot? caps = null;
            try { caps = await workspace.Api.GetSeatCapabilitiesAsync(bot.Id); } catch { /* optional */ }
            var content = new StackPanel();
            content.Children.Add(new TextBlock { Text = $"{bot.DisplayName} の席の状態", FontWeight = FontWeights.SemiBold, FontSize = 13, Margin = new Thickness(0, 0, 0, 4) });
            var effectiveModel = info.Effective?.Model ?? (string.IsNullOrEmpty(bot.Model) ? "既定" : bot.Model);
            var effectiveEffort = info.Effective?.Effort ?? (string.IsNullOrEmpty(bot.ReasoningEffort) ? "既定" : bot.ReasoningEffort);
            content.Children.Add(new TextBlock { Text = $"ハーネス: {info.Harness ?? bot.Harness} / 状態: {info.State ?? "unknown"}", FontSize = 12 });
            content.Children.Add(new TextBlock { Text = $"実効モデル: {effectiveModel} / エフォート: {effectiveEffort}", FontSize = 12 });
            content.Children.Add(new TextBlock { Text = $"モード: {(info.InteractionMode == "plan" ? "Plan" : "標準")} · {(info.RuntimeMode == "supervised" ? "確認あり" : "Turbo")}", FontSize = 12, Margin = new Thickness(0, 0, 0, 4) });
            var capLines = SeatControlApi.CapabilityLines(caps);
            if (capLines.Length > 0)
            {
                content.Children.Add(new TextBlock { Text = string.Join("  ", capLines), FontSize = 11, Foreground = Brushes.Gray, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 0, 0, 6) });
            }

            if (info.McpServers is { Length: > 0 })
            {
                content.Children.Add(new TextBlock { Text = "席ローカル MCP", FontWeight = FontWeights.SemiBold, FontSize = 12, Margin = new Thickness(0, 4, 0, 2) });
                foreach (var server in info.McpServers)
                {
                    var mcpRow = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 0, 0, 4) };
                    mcpRow.Children.Add(new TextBlock { Text = $"{server.DisplayName} ({server.Status ?? "unknown"})", FontSize = 12, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 8, 0) });
                    if (info.Harness == "claude-machine")
                    {
                        var name = server.DisplayName;
                        var reconnect = new Button { Content = "再接続", FontSize = 11, Padding = new Thickness(8, 2, 8, 2) };
                        reconnect.Click += async (_, _) =>
                        {
                            reconnect.IsEnabled = false;
                            try { await workspace.Api.ReconnectSeatMcpAsync(bot.Id, name); await RenderInspectPanelAsync(); }
                            catch (Exception ex) { errorText.Text = ex.Message; errorText.Visibility = Visibility.Visible; }
                            finally { reconnect.IsEnabled = true; }
                        };
                        mcpRow.Children.Add(reconnect);
                    }
                    content.Children.Add(mcpRow);
                }
            }

            var actions = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 4, 0, 0) };
            var refreshBtn = new Button { Content = "更新", Padding = new Thickness(10, 4, 10, 4), Margin = new Thickness(0, 0, 8, 0) };
            refreshBtn.Click += async (_, _) => await RenderInspectPanelAsync();
            var closeBtn = new Button { Content = "閉じる", Padding = new Thickness(10, 4, 10, 4) };
            closeBtn.Click += (_, _) => { activePanel = null; panelHost.Visibility = Visibility.Collapsed; };
            actions.Children.Add(refreshBtn);
            actions.Children.Add(closeBtn);
            content.Children.Add(actions);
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
        Padding = new Thickness(10, 3, 10, 3),
        Background = Brushes.White,
        BorderBrush = new SolidColorBrush(Color.FromRgb(0xE0, 0xDB, 0xE8)),
        BorderThickness = new Thickness(1),
    };
}
