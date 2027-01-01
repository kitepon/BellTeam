using System.Net;
using System.Windows;
using System.Windows.Controls;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

public sealed partial class SettingsWindow
{
    // Prohibition Rules (ratchet-rules-api.md): top-level page under あなたとチーム; also reachable from Rules for backward compatibility.
    private async Task RatchetRulesPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.RatchetRules);
        var editor = new RatchetRulesEditor(workspace, token, saving => Busy = saving);
        page.Children.Add(editor);
        await editor.LoadAsync();
    }

    internal async Task OpenRatchetRulesAsync()
    {
        if (lifetime is null || inSubPage || selected != SettingsPage.Rules) return;
        var page = NewPage(null, scroll: false);
        var editor = new RatchetRulesEditor(workspace, lifetime.Token, saving => Busy = saving);
        page.Children.Add(editor);
        ShowSubPage(AppStrings.SettingsRatchetRules_Title, new ScrollViewer { Content = page, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled }, Reopen);
        await editor.LoadAsync();
    }
}

internal sealed class RatchetRulesEditor : StackPanel
{
    private readonly Workspace workspace;
    private readonly CancellationToken token;
    private readonly Action<bool> setBusy;
    private readonly TextBox box;
    private readonly Border boxCard;
    private readonly StackPanel notes = new();
    private Button? saveButton;
    private RatchetRulesRecord? record;
    private string basis = RatchetRules.NoFileHash;
    private RatchetError[] errors = [];
    private string? readError, message, conflictHash;
    private bool passed, saved;
    // stale-read.machine.json
    private readonly StaleRead retryingRead = new();
    private bool retrying { get => retryingRead.Stale; set => retryingRead.Stale = value; }
    // one-send.machine.json
    private readonly OneSend workingFlight = new();
    private bool working { get => workingFlight.Sending; set => workingFlight.Sending = value; }
    // one-send.machine.json
    private readonly OneSend readingFlight = new();
    private bool reading { get => readingFlight.Sending; set => readingFlight.Sending = value; }
    private int failures;
    private ReadRetry? retry;
    private ReadRetry Retry => retry ??= new(workspace.RetryDelayAsync, token);

    public RatchetRulesEditor(Workspace workspace, CancellationToken token, Action<bool> setBusy)
    {
        this.workspace = workspace; this.token = token; this.setBusy = setBusy;
        (var boxField, box) = Field(AppStrings.SettingsRatchetRules_CustomHeader, "", multiline: true, minHeight: 240, placeholder: AppStrings.SettingsRatchetRules_Placeholder);
        boxCard = Card(boxField); // one card for the life of the view: the field cannot move to a second parent
        // Typing makes the last check and the saved note stale; only the notes are redrawn so the caret stays in the box.
        box.TextChanged += (_, _) =>
        {
            if (saveButton is not null) saveButton.IsEnabled = !working && box.Text != record?.Custom.Text;
            if (passed || saved || errors.Length != 0) { passed = saved = false; errors = []; RenderNotes(); }
        };
    }

    public Task LoadAsync() => ReadAsync(replaceDraft: true);

    // A failed read retries on the capped backoff until it works (client rule); a refusal (sign-in / owner / old server) does not.
    private async Task ReadAsync(bool replaceDraft)
    {
        if (reading || token.IsCancellationRequested) return;
        Retry.Cancel();
        retrying = false; reading = true; readError = null;
        Render();
        try
        {
            var read = await RatchetRules.ReadAsync(workspace.Management.Api, token);
            token.ThrowIfCancellationRequested();
            failures = 0; record = read; basis = read.Custom.Hash;
            if (replaceDraft) { box.Text = read.Custom.Text; errors = []; passed = saved = false; message = null; conflictHash = null; }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (BellApiException error) when (error.Status is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden) { readError = AppStrings.SettingsRatchetRules_Denied; }
        catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound) { readError = AppStrings.SettingsRatchetRules_NotFound; }
        catch (BellApiException error) when (error.Code == "RATCHET_RULES_UNAVAILABLE") { readError = AppStrings.SettingsRatchetRules_Unavailable; retrying = true; }
        catch (Exception error) { readError = AppStrings.SettingsRatchetRules_ReadFailed(error.Message); retrying = true; }
        finally { reading = false; }
        if (token.IsCancellationRequested) return;
        Render();
        if (retrying) Retry.Schedule(failures++, () => ReadAsync(replaceDraft));
    }

    private async Task ValidateAsync()
    {
        if (working || token.IsCancellationRequested) return;
        Begin();
        try
        {
            var check = await RatchetRules.ValidateAsync(workspace.Management.Api, box.Text, token);
            token.ThrowIfCancellationRequested();
            errors = check.Errors; passed = check.Ok;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { message = EditorText.Failure(error); }
        End();
    }

    private async Task SaveAsync(string expect)
    {
        if (working || token.IsCancellationRequested) return;
        Begin();
        setBusy(true);
        var text = box.Text;
        var check = false;
        try
        {
            var result = await RatchetRules.SaveAsync(workspace.Management.Api, text, expect, token);
            token.ThrowIfCancellationRequested();
            switch (result)
            {
                case RatchetSave.Saved done: basis = done.Hash; record = record! with { Custom = new(text, done.Hash, done.Rules) }; saved = true; break;
                case RatchetSave.Conflict stale: conflictHash = stale.Hash; message = AppStrings.SettingsRatchetRules_Conflict; break;
                case RatchetSave.Invalid bad: errors = bad.Errors; message = AppStrings.SettingsRatchetRules_Invalid; break;
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { setBusy(false); return; }
        catch (BellApiException error) when (error.Status == HttpStatusCode.BadRequest) { message = AppStrings.SettingsRatchetRules_Request(error.Message); }
        catch (BellApiException error) when (error.Code == "RATCHET_RULES_UNAVAILABLE") { message = AppStrings.SettingsRatchetRules_Unavailable; }
        catch (Exception error) { check = BellApiException.IsResultUnconfirmed(error); message = EditorText.Failure(error); }
        setBusy(false);
        if (check) await VerifyAsync(text);
        else End();
    }

    // A save whose answer was lost is not resent: read what the server holds. Same text → it was saved; otherwise the draft stays (changed hash = someone else saved).
    private async Task VerifyAsync(string text)
    {
        try
        {
            var read = await RatchetRules.ReadAsync(workspace.Management.Api, token);
            token.ThrowIfCancellationRequested();
            record = read;
            if (read.Custom.Text == text) { basis = read.Custom.Hash; saved = true; message = null; }
            else if (read.Custom.Hash != basis) { conflictHash = read.Custom.Hash; message = AppStrings.SettingsRatchetRules_Conflict; }
            else message = AppStrings.SettingsRatchetRules_NotSaved;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { message = EditorText.Failure(error); }
        End();
    }

    private void Begin() { working = true; saved = passed = false; errors = []; message = null; conflictHash = null; box.IsReadOnly = true; Render(); }
    private void End() { working = false; box.IsReadOnly = false; if (!token.IsCancellationRequested) Render(); }

    private void Render()
    {
        Children.Clear();
        Children.Add(Text(AppStrings.SettingsRatchetRules_Title, 24, Ink, FontWeights.SemiBold));
        Children.Add(Text(AppStrings.SettingsRatchetRules_Intro, 14, Secondary, null, new Thickness(0, 8, 0, 12)));
        if (readError is not null) Children.Add(Banner(readError));
        if (reading) Children.Add(Text(AppStrings.SettingsRatchetRules_Loading, 13, Secondary));
        if (!reading && readError is not null) Children.Add(Command(AppStrings.ApprovalsWindow_Toolbar_15, () => _ = ReadAsync(record is null)));
        if (record is null) return;

        var builtin = new StackPanel();
        foreach (var rule in record.Builtin.Rules) builtin.Children.Add(RuleCard(rule));
        Children.Add(new Expander { Header = AppStrings.SettingsRatchetRules_BuiltinHeader(record.Builtin.Rules.Length), Content = builtin, Margin = new Thickness(0, 0, 0, 14) });

        Children.Add(Text(AppStrings.SettingsRatchetRules_CustomHeader, 16, Ink, FontWeights.SemiBold));
        Children.Add(Text(record.Custom.Rules.Length == 0 ? AppStrings.SettingsRatchetRules_CustomNone
            : AppStrings.SettingsRatchetRules_CustomNow(record.Custom.Rules.Length, string.Join("、", record.Custom.Rules.Select(rule => rule.Id))), 13, Secondary, null, new Thickness(0, 4, 0, 8)));
        Children.Add(boxCard);

        var commands = Commands();
        commands.Children.Add(Command(AppStrings.SettingsRatchetRules_Validate, () => _ = ValidateAsync(), !working));
        saveButton = Command(AppStrings.EditorForm_SaveLabel_1, () => _ = SaveAsync(basis), !working && box.Text != record.Custom.Text, primary: true);
        commands.Children.Add(saveButton);
        Children.Add(commands);
        Children.Add(notes);
        RenderNotes();
    }

    private void RenderNotes()
    {
        notes.Children.Clear();
        if (working) notes.Children.Add(Text(AppStrings.SettingsPages_ProfilePageAsync_13, 13, Secondary));
        if (message is not null) notes.Children.Add(Banner(message));
        foreach (var error in errors)
            notes.Children.Add(Banner(error.Line is { } line ? AppStrings.SettingsRatchetRules_ErrorLine(line, error.Message) : error.Message));
        if (conflictHash is { } latest)
        {
            var choices = Commands();
            choices.Children.Add(Command(AppStrings.SettingsRatchetRules_Reload, () => _ = ReadAsync(replaceDraft: true), !working));
            choices.Children.Add(Command(AppStrings.SettingsRatchetRules_Overwrite, () => _ = SaveAsync(latest), !working, primary: true));
            notes.Children.Add(choices);
        }
        if (passed) notes.Children.Add(Text(AppStrings.SettingsRatchetRules_CheckOk, 13, Violet, null, new Thickness(0, 6, 0, 0)));
        if (saved) notes.Children.Add(Text(AppStrings.SettingsRatchetRules_Saved, 13, Violet, null, new Thickness(0, 6, 0, 0)));
    }

    private static Border RuleCard(RatchetRule rule)
    {
        var content = new StackPanel();
        var head = new StackPanel { Orientation = Orientation.Horizontal };
        head.Children.Add(Text(rule.Id, 14, Ink, FontWeights.SemiBold));
        var badge = Badge(rule.Level switch
        {
            "enforce" => AppStrings.SettingsRatchetRules_LevelEnforce, "warn" => AppStrings.SettingsRatchetRules_LevelWarn, "shadow" => AppStrings.SettingsRatchetRules_LevelShadow, _ => rule.Level
        }, rule.Level == "enforce" ? SettingsTone.Orange : SettingsTone.Gray);
        badge.Margin = new Thickness(10, 0, 0, 0);
        head.Children.Add(badge);
        content.Children.Add(head);
        if (rule.Say.Length != 0) content.Children.Add(Text(rule.Say, 13, Ink, null, new Thickness(0, 6, 0, 0)));
        if (!string.IsNullOrEmpty(rule.Fix)) content.Children.Add(Text(AppStrings.SettingsRatchetRules_Fix(rule.Fix), 12, Secondary, null, new Thickness(0, 4, 0, 0)));
        var card = Card(content);
        card.Margin = new Thickness(0, 8, 0, 0);
        return card;
    }

    private static WrapPanel Commands() => new() { Margin = new Thickness(0, 10, 0, 2) };

    private static Button Command(string label, Action action, bool enabled = true, bool primary = false)
    {
        var button = Capsule(label, primary ? Violet : Fill, primary ? System.Windows.Media.Brushes.White : Violet, 8);
        button.HorizontalAlignment = HorizontalAlignment.Left;
        button.Margin = new Thickness(0, 0, 7, 5);
        button.IsEnabled = enabled;
        button.Click += (_, _) => action();
        return button;
    }
}
