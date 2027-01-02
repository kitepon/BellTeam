using System.Globalization;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

// 振り分け専用 AI (bellteam.routing-settings.v1): two optional keys, which AI goes first and what it routes.
public sealed class RoutingSettingsEditor : EditorWindow
{
    private sealed record KeyField(TextBlock State, TextBox Box, CheckBox Remove)
    {
        // null = unchanged, "" = clear, otherwise the new key.
        public string? Value => Remove.IsChecked == true ? "" : Box.Text?.Trim() is { Length: > 0 } typed ? typed : null;
        public bool Remains(bool configured) => Value is { } value ? value.Length > 0 : configured;
    }

    private readonly LinuxWorkspace workspace;
    private RoutingSettings? original;
    private KeyField? typeSafe, gemini;
    private ComboBox? priority;
    private readonly StackPanel head = new(), notices = new();
    private readonly CheckBox room = Toggle(LinuxStrings.RoutingSettings_RoomRouting, "routing-room");
    private readonly CheckBox clone = Toggle(LinuxStrings.RoutingSettings_CloneOffload, "routing-clone");
    private readonly TextBlock guard = Note(LinuxStrings.RoutingSettings_KeyRequired);
    // What the Owner chose, kept while no key would remain and the switches are shown off.
    private bool wantRoom, wantClone, syncing;

    public RoutingSettingsEditor(LinuxWorkspace workspace, string title) : base(title, workspace.ConnectionToken)
    {
        this.workspace = workspace;
        Deactivated += (_, _) => ClearSecrets(); Closed += (_, _) => ClearSecrets(); PageClosed += ClearSecrets;
        room.IsCheckedChanged += (_, _) => { if (!syncing) wantRoom = room.IsChecked == true; };
        clone.IsCheckedChanged += (_, _) => { if (!syncing) wantClone = clone.IsChecked == true; };
    }

    public void ClearSecrets() { if (typeSafe is not null) typeSafe.Box.Text = ""; if (gemini is not null) gemini.Box.Text = ""; }

    // false: an older server has no such settings, and the caller opens the generic feature editor.
    public async Task<bool> InitializeAsync()
    {
        SaveButton.IsEnabled = false; ShowStatus(LinuxStrings.FeatureEditor_InitializeAsync_1);
        try
        {
            var read = await workspace.Planning.RoutingSettingsAsync(Token); Token.ThrowIfCancellationRequested();
            if (read is null) return false;
            Build(read); ShowStatus(""); SaveButton.IsEnabled = true;
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        catch (Exception) { ShowStatus(LinuxStrings.FeatureEditor_InitializeAsync_10); }
        return true;
    }

    private void Build(RoutingSettings routing)
    {
        original = routing; wantRoom = routing.Features.RoomRouting; wantClone = routing.Features.CloneOffload;
        Body.Children.Add(head); Body.Children.Add(notices);
        typeSafe = Key(LinuxStrings.RoutingSettings_TypeSafeKey, "routing-typesafe", null);
        gemini = Key(LinuxStrings.RoutingSettings_GeminiKey, "routing-gemini", LinuxStrings.RoutingSettings_GeminiNote);
        priority = Choice(LinuxStrings.RoutingSettings_Priority, [new FormOption(RoutingSettings.PriorityTypeSafe, "TypeSafe"), new FormOption(RoutingSettings.PriorityGemini, "Google Gemini")], routing.Priority);
        AutomationProperties.SetAutomationId(priority, "routing-priority");
        Body.Children.Add(Note(LinuxStrings.RoutingSettings_PriorityNote));
        Body.Children.Add(room); Body.Children.Add(clone); Body.Children.Add(guard);
        SaveAction = SaveAsync;
        Show(routing);
    }

    private static CheckBox Toggle(string label, string id)
    {
        var box = SettingsUi.Violeted(new CheckBox { Content = new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap }, Margin = new Thickness(0, 6, 0, 0) });
        AutomationProperties.SetName(box, label); AutomationProperties.SetAutomationId(box, id); return box;
    }
    private static TextBlock Note(string text) => new() { Text = text, TextWrapping = TextWrapping.Wrap, FontSize = 13, Foreground = BellTheme.Muted, Margin = new Thickness(0, 4) };

    private KeyField Key(string label, string id, string? note)
    {
        Body.Children.Add(new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap, FontWeight = FontWeight.SemiBold, Margin = new Thickness(0, 14, 0, 4) });
        if (note is not null) Body.Children.Add(Note(note));
        var state = new TextBlock { FontSize = 14 };
        var box = new TextBox { PasswordChar = '•', Margin = new Thickness(0, 5), Padding = new Thickness(10, 8), FontSize = 16 };
        AutomationProperties.SetName(box, label); AutomationProperties.SetAutomationId(box, id + "-key");
        var remove = SettingsUi.Violeted(new CheckBox { Content = new TextBlock { Text = LinuxStrings.FeatureEditor_InitializeAsync_8, TextWrapping = TextWrapping.Wrap } });
        AutomationProperties.SetName(remove, label + " " + LinuxStrings.FeatureEditor_InitializeAsync_8); AutomationProperties.SetAutomationId(remove, id + "-remove");
        box.TextChanged += (_, _) => Guard();
        remove.IsCheckedChanged += (_, _) => { if (remove.IsChecked == true) box.Text = ""; box.IsEnabled = remove.IsChecked != true; Guard(); };
        Body.Children.Add(state); Body.Children.Add(box); Body.Children.Add(remove);
        return new(state, box, remove);
    }

    // The parts that say what the server holds now.
    private void Show(RoutingSettings routing)
    {
        head.Children.Clear(); notices.Children.Clear();
        var status = routing.Status == "disabled" ? LinuxStrings.RoutingSettings_Off : new FeatureSetting { Id = RoutingSettings.FeatureId, Title = "", Status = routing.Status, Fields = [], ApplyFailed = routing.Error is not null }.StatusText;
        var badge = SettingsUi.Badge(status, routing.Status switch { "enabled" => SettingsTone.Green, "error" => SettingsTone.Red, _ => SettingsTone.Gray });
        badge.HorizontalAlignment = HorizontalAlignment.Left; AutomationProperties.SetAutomationId(badge, "routing-status");
        head.Children.Add(new TextBlock { Text = LinuxStrings.Settings_Heading_Routing, TextWrapping = TextWrapping.Wrap, FontSize = 20, FontWeight = FontWeight.SemiBold, Margin = new Thickness(0, 0, 0, 8) });
        head.Children.Add(badge);
        if (routing.Error is not null) notices.Children.Add(new TextBlock { Text = LinuxStrings.FeatureEditor_InitializeAsync_4, TextWrapping = TextWrapping.Wrap, Foreground = BellTheme.Red, Margin = new Thickness(0, 8, 0, 0) });
        // A switch to the other AI is not an error, so it is told quietly and only here.
        var runtime = routing.Runtime;
        if (runtime.State is "fallback" or "unavailable")
        {
            var lines = new StackPanel();
            if (runtime.Message is { Length: > 0 } message) lines.Children.Add(Note(message));
            if (runtime.CooldownUntil is { } until) lines.Children.Add(Note(LinuxStrings.RoutingSettings_Cooldown(until.ToLocalTime().ToString("g", CultureInfo.CurrentCulture))));
            var card = new Border { Child = lines, Background = BellTheme.ButtonFill, CornerRadius = new CornerRadius(10), Padding = new Thickness(12, 6), Margin = new Thickness(0, 10, 0, 0) };
            AutomationProperties.SetAutomationId(card, "routing-runtime");
            notices.Children.Add(card);
        }
        State(typeSafe!, routing.Providers.TypeSafe.Configured); State(gemini!, routing.Providers.Gemini.Configured);
        Guard();
    }

    private static void State(KeyField field, bool configured)
    {
        field.State.Text = configured ? LinuxStrings.FeatureEditor_InitializeAsync_6 : LinuxStrings.FeatureEditor_InitializeAsync_7;
        field.Remove.IsVisible = configured; if (!configured) field.Remove.IsChecked = false;
    }

    private bool AnyKeyRemains() => original is { } routing && typeSafe is not null && gemini is not null
        && (typeSafe.Remains(routing.Providers.TypeSafe.Configured) || gemini.Remains(routing.Providers.Gemini.Configured));

    private void Guard()
    {
        if (typeSafe is null || gemini is null) return;
        var any = AnyKeyRemains();
        syncing = true;
        room.IsEnabled = clone.IsEnabled = any; room.IsChecked = any && wantRoom; clone.IsChecked = any && wantClone;
        syncing = false;
        guard.IsVisible = !any;
    }

    private async Task<bool> SaveAsync()
    {
        var current = original!;
        string? typeSafeKey = typeSafe!.Value, geminiKey = gemini!.Value;
        if (typeSafeKey is { Length: > 0 } && !RoutingSettings.IsValidApiKey(typeSafeKey) || geminiKey is { Length: > 0 } && !RoutingSettings.IsValidApiKey(geminiKey))
        {
            ShowStatus(LinuxStrings.RoutingSettings_InvalidKey); return false;
        }
        var chosen = (priority!.SelectedItem as FormOption)?.Id ?? current.Priority;
        var features = AnyKeyRemains() ? new RoutingFeatures(wantRoom, wantClone) : new RoutingFeatures(false, false);
        if (typeSafeKey is null && geminiKey is null && chosen == current.Priority && features == current.Features) return true;
        // The server takes a structured save only with both the priority and the switches, changed or not.
        var update = new RoutingSettingsUpdate(current.Revision, typeSafeKey, geminiKey, chosen, features);
        try
        {
            var saved = await workspace.Planning.SaveRoutingSettingsAsync(update, Token);
            ClearSecrets();
            if (saved.Routing.Error is null) return true;
            Saved = true; ShowStatus(LinuxStrings.FeatureEditor_InitializeAsync_9); return false;
        }
        catch (RoutingSettingsException error) when (error is { IsConflict: true, ConflictRouting: { } latest })
        {
            // The draft stays; only what the Owner did not touch follows the other device.
            if (wantRoom == current.Features.RoomRouting) wantRoom = latest.Features.RoomRouting;
            if (wantClone == current.Features.CloneOffload) wantClone = latest.Features.CloneOffload;
            if (chosen == current.Priority) priority.SelectedItem = priority.Items.OfType<FormOption>().First(option => option.Id == latest.Priority);
            original = latest; Show(latest);
            ShowStatus(LinuxStrings.RoutingSettings_Conflict); return false;
        }
        // The Core's messages are Japanese only; the code picks this app's own words.
        catch (RoutingSettingsException error)
        {
            ShowStatus(error.Code switch { "ROUTING_KEY_REQUIRED" => LinuxStrings.RoutingSettings_KeyRequired, "ROUTING_INPUT_INVALID" => LinuxStrings.RoutingSettings_InvalidKey, _ => LinuxStrings.RoutingSettings_SaveFailed });
            return false;
        }
    }
}
