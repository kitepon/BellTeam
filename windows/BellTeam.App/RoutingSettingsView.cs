using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Media;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

/// <summary>Dedicated settings editor for unified 振り分け専用 AI (bellteam.routing-settings.v1). Mirrors OnePasswordView.</summary>
internal sealed class RoutingSettingsView
{
    private readonly Workspace workspace;
    private readonly CancellationToken token;
    private readonly Action<bool> setBusy;
    private readonly Action<FeatureSetting>? changed;
    private readonly Action fallbackToLegacy;

    private RoutingSettings? current;
    private string priority = RoutingSettings.PriorityTypeSafe;
    private bool roomRouting, cloneOffload, clearTypeSafe, clearGemini, loaded, saving, loading;
    private string? errorText, noticeText, savedText;
    private bool dirty;

    private readonly OneSend read = new(), write = new();
    private readonly StackPanel content = new(), loadFailure = new();
    private readonly TextBlock loadingLine = Text(AppStrings.FeatureEditor_InitializeAsync_1, 13, Secondary, null, new Thickness(0, 10, 0, 0));
    private readonly TextBlock loadErrorLine = Text("", 12, Red, null, new Thickness(0, 6, 0, 0));

    private readonly Border headerBadgeHost = new() { HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 0, 0, 4) };
    private readonly Border runtimeCard = new() { Background = Brushes.White, CornerRadius = new CornerRadius(10), Padding = new Thickness(18, 12, 18, 12), Margin = new Thickness(0, 12, 0, 0) };
    private readonly TextBlock runtimeLine = Text("", 13, Ink);
    private readonly TextBlock runtimeSub = Text("", 12, Muted, null, new Thickness(0, 4, 0, 0));
    private readonly Border errorCard = new() { Background = Brushes.White, CornerRadius = new CornerRadius(10), Padding = new Thickness(18, 12, 18, 12), Margin = new Thickness(0, 12, 0, 0) };
    private readonly TextBlock serverErrorLine = Text("", 12, Red);

    private readonly PasswordBox typeSafeBox = MakeSecretBox("TypeSafe API キー");
    private readonly TextBlock typeSafeHint = Text("", 13, Secondary);
    private readonly TextBlock typeSafeState = Text("", 12, Muted);
    private readonly ToggleButton typeSafeClear = new() { Content = "削除する", FontSize = 12, Padding = new Thickness(10, 4, 10, 4), Margin = new Thickness(10, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };

    private readonly PasswordBox geminiBox = MakeSecretBox("Google Gemini 有料版 API キー");
    private readonly TextBlock geminiHint = Text("", 13, Secondary);
    private readonly TextBlock geminiState = Text("", 12, Muted);
    private readonly ToggleButton geminiClear = new() { Content = "削除する", FontSize = 12, Padding = new Thickness(10, 4, 10, 4), Margin = new Thickness(10, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center };

    private readonly ComboBox priorityBox;
    private readonly (Grid Row, ToggleButton Switch) roomParts = SwitchRow("ルーム応答の振り分け");
    private readonly (Grid Row, ToggleButton Switch) cloneParts = SwitchRow("忙しい時の分身への振り分け");
    private readonly TextBlock guardLine = Text("", 12, Orange);
    private readonly TextBlock noticeLine = Text("", 12, Orange);
    private readonly TextBlock savedLine = Text("", 12, Green);
    private readonly TextBlock formErrorLine = Text("", 12, Red);
    private readonly Button save = Capsule("保存", Violet, Brushes.White, 8, 13, new Thickness(18, 8, 18, 8));
    private readonly GroupCard saveGroup = new();
    private readonly Border guardRow, noticeRow, savedRow, errorRow;
    private bool updatingUi;

    public Task Ready { get; }

    public RoutingSettingsView(Workspace workspace, Panel form, CancellationToken token, Action<bool> setBusy, Action fallbackToLegacy, Action<FeatureSetting>? changed = null)
    {
        this.workspace = workspace;
        this.token = token;
        this.setBusy = setBusy;
        this.fallbackToLegacy = fallbackToLegacy;
        this.changed = changed;
        token.Register(ClearSecrets);
        workspace.SettingsChanged += OnSettingsChanged;
        token.Register(() => workspace.SettingsChanged -= OnSettingsChanged);

        typeSafeHint.IsHitTestVisible = false; typeSafeHint.VerticalAlignment = VerticalAlignment.Center;
        geminiHint.IsHitTestVisible = false; geminiHint.VerticalAlignment = VerticalAlignment.Center;
        typeSafeBox.PasswordChanged += (_, _) => { if (updatingUi) return; if (typeSafeBox.Password.Length > 0) clearTypeSafe = false; dirty = true; Refresh(); };
        geminiBox.PasswordChanged += (_, _) => { if (updatingUi) return; if (geminiBox.Password.Length > 0) clearGemini = false; dirty = true; Refresh(); };
        typeSafeClear.Checked += (_, _) => { if (updatingUi) return; typeSafeBox.Clear(); clearTypeSafe = true; dirty = true; Refresh(); };
        typeSafeClear.Unchecked += (_, _) => { if (updatingUi) return; clearTypeSafe = false; dirty = true; Refresh(); };
        geminiClear.Checked += (_, _) => { if (updatingUi) return; geminiBox.Clear(); clearGemini = true; dirty = true; Refresh(); };
        geminiClear.Unchecked += (_, _) => { if (updatingUi) return; clearGemini = false; dirty = true; Refresh(); };

        System.Windows.Automation.AutomationProperties.SetAutomationId(typeSafeBox, "routing-typesafe-key");
        System.Windows.Automation.AutomationProperties.SetAutomationId(geminiBox, "routing-gemini-key");
        System.Windows.Automation.AutomationProperties.SetAutomationId(typeSafeClear, "routing-typesafe-clear");
        System.Windows.Automation.AutomationProperties.SetAutomationId(geminiClear, "routing-gemini-clear");

        priorityBox = new ComboBox
        {
            ItemsSource = new[] { new FormOption(RoutingSettings.PriorityTypeSafe, "TypeSafe"), new FormOption(RoutingSettings.PriorityGemini, "Google Gemini") },
            DisplayMemberPath = nameof(FormOption.Label),
            SelectedValuePath = nameof(FormOption.Id),
            SelectedValue = priority,
            FontSize = 13,
            Padding = new Thickness(10, 5, 10, 5),
        };
        System.Windows.Automation.AutomationProperties.SetName(priorityBox, "優先するプロバイダ");
        System.Windows.Automation.AutomationProperties.SetAutomationId(priorityBox, "routing-priority");
        priorityBox.SelectionChanged += (_, _) =>
        {
            if (updatingUi || priorityBox.SelectedValue is not string value || value == priority) return;
            priority = value; dirty = true; Refresh();
        };

        roomParts.Switch.Checked += (_, _) => { if (updatingUi) return; roomRouting = true; dirty = true; Refresh(); };
        roomParts.Switch.Unchecked += (_, _) => { if (updatingUi) return; roomRouting = false; dirty = true; Refresh(); };
        cloneParts.Switch.Checked += (_, _) => { if (updatingUi) return; cloneOffload = true; dirty = true; Refresh(); };
        cloneParts.Switch.Unchecked += (_, _) => { if (updatingUi) return; cloneOffload = false; dirty = true; Refresh(); };
        System.Windows.Automation.AutomationProperties.SetAutomationId(roomParts.Switch, "routing-room-toggle");
        System.Windows.Automation.AutomationProperties.SetAutomationId(cloneParts.Switch, "routing-clone-toggle");

        save.HorizontalAlignment = HorizontalAlignment.Stretch;
        save.Click += async (_, _) => await SaveAsync();
        System.Windows.Automation.AutomationProperties.SetAutomationId(save, "routing-save");

        runtimeCard.Child = new StackPanel { Children = { runtimeLine, runtimeSub } };
        errorCard.Child = serverErrorLine;

        var tsHead = new DockPanel();
        DockPanel.SetDock(typeSafeClear, Dock.Right); tsHead.Children.Add(typeSafeClear);
        DockPanel.SetDock(typeSafeState, Dock.Right); tsHead.Children.Add(typeSafeState);
        tsHead.Children.Add(Text("TypeSafe API キー", 13, Ink, FontWeights.SemiBold));
        var tsInput = new Grid { Margin = new Thickness(0, 8, 0, 0) }; tsInput.Children.Add(typeSafeBox); tsInput.Children.Add(typeSafeHint);

        var gmHead = new DockPanel();
        DockPanel.SetDock(geminiClear, Dock.Right); gmHead.Children.Add(geminiClear);
        DockPanel.SetDock(geminiState, Dock.Right); gmHead.Children.Add(geminiState);
        gmHead.Children.Add(Text("Google Gemini 有料版 API キー", 13, Ink, FontWeights.SemiBold));
        var gmInput = new Grid { Margin = new Thickness(0, 8, 0, 0) }; gmInput.Children.Add(geminiBox); gmInput.Children.Add(geminiHint);
        var paidNote = Text("Google Gemini の有料版（Paid tier）API キー専用・無料枠不可・OpenCode 用キーとは別管理", 12, Muted, null, new Thickness(0, 6, 0, 0));

        var keysGroup = new GroupCard(
            Row(new StackPanel { Children = { tsHead, tsInput } }),
            Row(new StackPanel { Children = { gmHead, gmInput, paidNote } }));

        var routingGroup = new GroupCard(
            Row(new ChoiceRow("優先するプロバイダ", priorityBox)),
            Row(Text("両方のキーがあると、優先側が使えない時にもう一方へ自動で切り替わります。", 12, Muted), 36),
            Row(roomParts.Row, 40),
            Row(cloneParts.Row, 40));

        guardRow = Row(guardLine, 34);
        noticeRow = Row(noticeLine, 34);
        savedRow = Row(savedLine, 34);
        errorRow = Row(formErrorLine, 34);
        saveGroup.Add(guardRow); saveGroup.Add(noticeRow); saveGroup.Add(savedRow); saveGroup.Add(errorRow); saveGroup.Add(Row(save, 46));

        var headRow = new DockPanel();
        DockPanel.SetDock(headerBadgeHost, Dock.Right); headRow.Children.Add(headerBadgeHost);
        headRow.Children.Add(Text("振り分け専用 AI", 17, Ink, FontWeights.Bold));

        content.Children.Add(headRow);
        content.Children.Add(runtimeCard);
        content.Children.Add(errorCard);
        content.Children.Add(FormSection("API キー", keysGroup));
        content.Children.Add(FormSection("優先順位と使う機能", routingGroup));
        content.Children.Add(new StackPanel { Margin = new Thickness(0, 22, 0, 0), Children = { saveGroup } });

        var reload = Capsule(AppStrings.OnePasswordView_OnePasswordView_6, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6));
        reload.HorizontalAlignment = HorizontalAlignment.Left; reload.Margin = new Thickness(0, 8, 0, 0);
        reload.Click += async (_, _) => await LoadAsync(preserveDraft: false);
        loadFailure.Children.Add(Text("振り分け専用 AI の設定を読み込めませんでした。", 15, Ink, FontWeights.SemiBold));
        loadFailure.Children.Add(loadErrorLine);
        loadFailure.Children.Add(reload);

        form.Children.Add(content);
        form.Children.Add(loadFailure);
        form.Children.Add(loadingLine);
        Ready = LoadAsync(preserveDraft: false);
    }

    public void ClearSecrets()
    {
        updatingUi = true;
        try { typeSafeBox.Clear(); geminiBox.Clear(); }
        finally { updatingUi = false; }
    }

    private void OnSettingsChanged(string? featureId)
    {
        if (token.IsCancellationRequested || saving) return;
        if (featureId is not null && featureId != RoutingSettings.FeatureId) return;
        _ = LoadAsync(preserveDraft: dirty);
    }

    private async Task LoadAsync(bool preserveDraft)
    {
        if (read.Sending) return;
        read.Begin(); loading = true; Refresh();
        try
        {
            var snapshot = await workspace.Planning.RoutingSettingsAsync(token);
            token.ThrowIfCancellationRequested();
            if (snapshot is null) { read.End(); loading = false; fallbackToLegacy(); return; }
            ApplySnapshot(snapshot, preserveDraft);
            loaded = true; errorText = null;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { errorText = UserError.Text(error); }
        read.End(); loading = false; Refresh();
    }

    private void ApplySnapshot(RoutingSettings snapshot, bool preserveDraft)
    {
        current = snapshot;
        if (!preserveDraft)
        {
            priority = snapshot.Priority;
            roomRouting = snapshot.Features.RoomRouting;
            cloneOffload = snapshot.Features.CloneOffload;
            clearTypeSafe = false;
            clearGemini = false;
            dirty = false;
            ClearSecrets();
        }
    }

    private RoutingSettingsUpdate BuildUpdate(RoutingSettings snapshot) => new(
        snapshot.Revision,
        TypeSafeApiKey: clearTypeSafe ? "" : typeSafeBox.Password.Trim() is { Length: > 0 } ts ? ts : null,
        GeminiApiKey: clearGemini ? "" : geminiBox.Password.Trim() is { Length: > 0 } gm ? gm : null,
        Priority: priority,
        Features: new RoutingFeatures(roomRouting, cloneOffload));

    internal static string? GuardProblem(RoutingSettings snapshot, RoutingSettingsUpdate update)
    {
        if (update.TypeSafeApiKey is { Length: > 0 } ts && !RoutingSettings.IsValidApiKey(ts))
            return "TypeSafe API キーの形式が正しくありません（空白や改行を含まない半角英数字・記号）。";
        if (update.GeminiApiKey is { Length: > 0 } gm && !RoutingSettings.IsValidApiKey(gm))
            return "Google Gemini API キーの形式が正しくありません（空白や改行を含まない半角英数字・記号）。";
        if (update.Features is { } f && (f.RoomRouting || f.CloneOffload) && !update.WillHaveAnyKey(snapshot.Providers))
            return "機能を有効にするには、TypeSafe または Google Gemini の API キーを 1 つ以上設定してください。";
        return null;
    }

    private async Task SaveAsync()
    {
        if (saving || loading || current is not { } snapshot) return;
        var update = BuildUpdate(snapshot);
        if (GuardProblem(snapshot, update) is { } problem) { errorText = problem; savedText = null; Refresh(); return; }
        write.Begin(); saving = true; setBusy(true); errorText = null; noticeText = null; savedText = null; Refresh();
        try
        {
            var result = await workspace.Planning.SaveRoutingSettingsAsync(update);
            ApplySnapshot(result.Routing, preserveDraft: false);
            ClearSecrets();
            savedText = "保存しました。";
            if (result.Setting is { } setting) changed?.Invoke(setting);
        }
        catch (RoutingSettingsException conflict) when (conflict.IsConflict)
        {
            if (conflict.ConflictRouting is { } server) ApplySnapshot(server, preserveDraft: true);
            else _ = LoadAsync(preserveDraft: true);
            noticeText = "別の端末で設定が更新されました。最新の内容を読み込みました。入力中の内容は保持しています。もう一度「保存」を押してください。";
        }
        catch (RoutingSettingsException oldServer) when (oldServer.IsOldServer)
        {
            fallbackToLegacy();
            return;
        }
        catch (Exception error)
        {
            errorText = UserError.Text(error);
        }
        finally
        {
            write.End(); saving = false; setBusy(false);
        }
        Refresh();
    }

    private void Refresh()
    {
        content.Visibility = loaded ? Visibility.Visible : Visibility.Collapsed;
        loadingLine.Visibility = !loaded && loading ? Visibility.Visible : Visibility.Collapsed;
        loadFailure.Visibility = !loaded && !loading && errorText is not null ? Visibility.Visible : Visibility.Collapsed;
        loadErrorLine.Text = loaded ? "" : errorText ?? "";
        if (!loaded || current is not { } snapshot) return;

        var (badgeText, tone) = snapshot.Status switch
        {
            "error" => ("反映エラー", SettingsTone.Orange),
            "enabled" => ("有効", SettingsTone.Green),
            "disabled" => ("オフ", SettingsTone.Gray),
            _ => ("未設定", SettingsTone.Gray),
        };
        headerBadgeHost.Child = Badge(badgeText, tone);

        var showRuntime = snapshot.Runtime.State is "fallback" or "unavailable";
        runtimeCard.Visibility = showRuntime ? Visibility.Visible : Visibility.Collapsed;
        if (showRuntime)
        {
            runtimeLine.Text = snapshot.Runtime.Message ?? (snapshot.Runtime.State == "fallback" ? "予備のプロバイダへ切り替えています。" : "一時的に利用できない状態です。");
            var cooldown = snapshot.Runtime.CooldownUntil is { } until ? $"再開予定: {until.ToLocalTime():yyyy/MM/dd HH:mm}" : "";
            runtimeSub.Text = cooldown;
            runtimeSub.Visibility = cooldown.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        }

        errorCard.Visibility = snapshot.Error is not null ? Visibility.Visible : Visibility.Collapsed;
        serverErrorLine.Text = snapshot.Error?.Message ?? snapshot.Error?.Code ?? "";

        updatingUi = true;
        try
        {
            typeSafeState.Text = snapshot.Providers.TypeSafe.Configured ? (clearTypeSafe ? "保存時に削除" : "設定済み") : "未設定";
            typeSafeClear.Visibility = snapshot.Providers.TypeSafe.Configured ? Visibility.Visible : Visibility.Collapsed;
            typeSafeClear.IsChecked = clearTypeSafe;
            typeSafeHint.Text = clearTypeSafe ? "保存時に削除されます" : snapshot.Providers.TypeSafe.Configured ? "変更する場合のみ入力" : "TypeSafe API キーを入力";
            typeSafeHint.Visibility = typeSafeBox.Password.Length == 0 ? Visibility.Visible : Visibility.Collapsed;

            geminiState.Text = snapshot.Providers.Gemini.Configured ? (clearGemini ? "保存時に削除" : "設定済み") : "未設定";
            geminiClear.Visibility = snapshot.Providers.Gemini.Configured ? Visibility.Visible : Visibility.Collapsed;
            geminiClear.IsChecked = clearGemini;
            geminiHint.Text = clearGemini ? "保存時に削除されます" : snapshot.Providers.Gemini.Configured ? "変更する場合のみ入力" : "Google Gemini 有料版 API キーを入力";
            geminiHint.Visibility = geminiBox.Password.Length == 0 ? Visibility.Visible : Visibility.Collapsed;

            priorityBox.SelectedValue = priority;
            roomParts.Switch.IsChecked = roomRouting;
            cloneParts.Switch.IsChecked = cloneOffload;
        }
        finally { updatingUi = false; }

        var guard = GuardProblem(snapshot, BuildUpdate(snapshot));
        guardLine.Text = guard ?? ""; saveGroup.SetVisible(guardRow, guard is not null);
        noticeLine.Text = noticeText ?? ""; saveGroup.SetVisible(noticeRow, noticeText is not null);
        savedLine.Text = savedText ?? ""; saveGroup.SetVisible(savedRow, savedText is not null);
        formErrorLine.Text = errorText ?? ""; saveGroup.SetVisible(errorRow, errorText is not null);

        save.Content = saving ? "保存中…" : "保存";
        save.IsEnabled = !saving && !loading && guard is null;
    }

    private static PasswordBox MakeSecretBox(string name)
    {
        var box = new PasswordBox { Style = null, FontSize = 13, Foreground = Ink, Background = Brushes.Transparent, BorderThickness = new Thickness(0), Padding = new Thickness(0), VerticalAlignment = VerticalAlignment.Center };
        System.Windows.Automation.AutomationProperties.SetName(box, name);
        return box;
    }
}
