using System.Net;
using System.Windows;
using System.Windows.Controls;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

public sealed partial class SettingsWindow
{
    // Settings / MCP (docs/mcp-inventory-contract.md Rev 2 §5): read-only commercial standard list, personal list with add and delete.
    private async Task McpPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Mcp);
        var view = new McpInventoryView(workspace, token, saving => Busy = saving);
        page.Children.Add(view);
        await view.LoadAsync();
    }
}

internal sealed class McpInventoryView : StackPanel
{
    private readonly Workspace workspace;
    private readonly CancellationToken token;
    private readonly Action<bool> setBusy;
    private readonly StackPanel form = new();
    private readonly TextBox idBox, nameBox, commandBox, argsBox, urlBox, envBox, headersBox;
    private readonly StackPanel stdioFields = new(), httpFields = new();
    private McpInventoryRecord? record;
    private string? readError, message, confirming;
    private bool formOpen, http;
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

    public McpInventoryView(Workspace workspace, CancellationToken token, Action<bool> setBusy)
    {
        this.workspace = workspace; this.token = token; this.setBusy = setBusy;
        // The form is built once: toggling the transport only hides a group, so typed text survives every redraw.
        (var idField, idBox) = Field(AppStrings.SettingsMcp_FieldId, "");
        (var nameField, nameBox) = Field(AppStrings.SettingsMcp_FieldName, "");
        (var commandField, commandBox) = Field(AppStrings.SettingsMcp_FieldCommand, "");
        (var argsField, argsBox) = Field(AppStrings.SettingsMcp_FieldArgs, "", multiline: true, minHeight: 56);
        (var envField, envBox) = Field(AppStrings.SettingsMcp_FieldEnv, "", multiline: true, minHeight: 56);
        (var urlField, urlBox) = Field(AppStrings.SettingsMcp_FieldUrl, "");
        (var headersField, headersBox) = Field(AppStrings.SettingsMcp_FieldHeaders, "", multiline: true, minHeight: 56);
        foreach (var field in new[] { commandField, argsField, envField }) { field.Margin = new Thickness(0, 6, 0, 0); stdioFields.Children.Add(Card(field)); }
        foreach (var field in new[] { urlField, headersField }) { field.Margin = new Thickness(0, 6, 0, 0); httpFields.Children.Add(Card(field)); }
        form.Children.Add(Card(idField)); form.Children.Add(Card(nameField));
        foreach (var card in form.Children.OfType<Border>()) card.Margin = new Thickness(0, 6, 0, 0);
        form.Children.Add(stdioFields); form.Children.Add(httpFields);
    }

    public Task LoadAsync() => ReadAsync();

    // A failed read retries on the capped backoff until it works (client rule); a refusal (sign-in / owner / old server) does not.
    private async Task ReadAsync()
    {
        if (reading || token.IsCancellationRequested) return;
        Retry.Cancel();
        retrying = false; reading = true; readError = null;
        Render();
        try
        {
            record = await McpInventory.ReadAsync(workspace.Management.Api, token);
            token.ThrowIfCancellationRequested();
            failures = 0;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (BellApiException error) when (error.Status is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden) { readError = AppStrings.SettingsMcp_Denied; }
        catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound) { readError = AppStrings.SettingsMcp_NotFound; }
        catch (Exception error) { readError = AppStrings.SettingsMcp_ReadFailed(error.Message); retrying = true; }
        finally { reading = false; }
        if (token.IsCancellationRequested) return;
        Render();
        if (retrying) Retry.Schedule(failures++, ReadAsync);
    }

    // Every write is followed by a read: the list on screen is always what the server holds.
    private async Task WriteAsync(Func<Task> write, Action? done = null)
    {
        if (working || token.IsCancellationRequested) return;
        working = true; message = null; confirming = null; setBusy(true); Render();
        try { await write(); token.ThrowIfCancellationRequested(); done?.Invoke(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { setBusy(false); return; }
        catch (Exception error) { message = Explain(error); }
        working = false; setBusy(false);
        if (token.IsCancellationRequested) return;
        try { record = await McpInventory.ReadAsync(workspace.Management.Api, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { message ??= AppStrings.SettingsMcp_ReadFailed(error.Message); }
        Render();
    }

    private static string Explain(Exception error) => error switch
    {
        FormatException line => AppStrings.SettingsMcp_BadLine(line.Message),
        BellApiException { Code: "MCP_ID_RESERVED" } => AppStrings.SettingsMcp_Reserved,
        BellApiException { Code: "MCP_ID_CONFLICT" } => AppStrings.SettingsMcp_Conflict,
        BellApiException { Code: "MCP_NOT_EDITABLE" } => AppStrings.SettingsMcp_NotEditable,
        BellApiException { Code: "MCP_NOT_FOUND" } => AppStrings.SettingsMcp_Gone,
        BellApiException { Code: "MCP_INVENTORY_OWNER_REQUIRED" } => AppStrings.SettingsMcp_Denied,
        BellApiException { Status: HttpStatusCode.BadRequest or HttpStatusCode.UnprocessableEntity or HttpStatusCode.RequestEntityTooLarge } bad => AppStrings.SettingsMcp_Invalid(bad.Message),
        _ => EditorText.Failure(error)
    };

    private McpAddition Draft() => http
        ? new(idBox.Text.Trim(), nameBox.Text.Trim(), "http", Url: urlBox.Text.Trim(), Headers: McpInventory.Pairs(headersBox.Text, ':'))
        : new(idBox.Text.Trim(), nameBox.Text.Trim(), "stdio", Command: commandBox.Text.Trim(), Args: McpInventory.Lines(argsBox.Text), Env: McpInventory.Pairs(envBox.Text, '='));

    private void Render()
    {
        Children.Clear();
        Children.Add(Text(AppStrings.SettingsMcp_Intro, 14, Secondary, null, new Thickness(0, 0, 0, 12)));
        if (readError is not null) Children.Add(Banner(readError));
        if (reading) Children.Add(Text(AppStrings.SettingsMcp_Loading, 13, Secondary));
        if (!reading && readError is not null) Children.Add(Command(AppStrings.ApprovalsWindow_Toolbar_15, () => _ = ReadAsync()));
        if (record is null) return;

        if (record.Sync.State == McpInventory.ApplyFailed)
        {
            Children.Add(Banner(record.Sync.Error is { Length: > 0 } why ? AppStrings.SettingsMcp_SyncFailed(why) : AppStrings.SettingsMcp_SyncFailedPlain));
            Children.Add(Command(AppStrings.SettingsMcp_Resync, () => _ = WriteAsync(() => McpInventory.SyncAsync(workspace.Management.Api, token)), !working));
        }
        if (message is not null) Children.Add(Banner(message));
        if (working) Children.Add(Text(AppStrings.SettingsMcp_Working, 13, Secondary));

        Children.Add(Section(AppStrings.SettingsMcp_CommercialHeader, record.Items.Where(item => item.Origin == "commercial")));
        var personal = record.Items.Where(item => item.Origin != "commercial").ToArray();
        Children.Add(Section(AppStrings.SettingsMcp_PersonalHeader, personal, AppStrings.SettingsMcp_PersonalNone));
        Children.Add(formOpen ? FormPanel() : Command(AppStrings.SettingsMcp_Add, () => { formOpen = true; Render(); }, !working, primary: true));
        Children.Add(Text(AppStrings.SettingsMcp_Note, 12, Secondary, null, new Thickness(0, 12, 0, 0)));
    }

    private StackPanel Section(string header, IEnumerable<McpItem> items, string? none = null)
    {
        var section = new StackPanel { Margin = new Thickness(0, 6, 0, 8) };
        section.Children.Add(Text(header, 16, Ink, FontWeights.SemiBold));
        var any = false;
        foreach (var item in items) { any = true; section.Children.Add(ItemCard(item)); }
        if (!any && none is not null) section.Children.Add(Text(none, 13, Secondary, null, new Thickness(0, 6, 0, 0)));
        return section;
    }

    private Border ItemCard(McpItem item)
    {
        var content = new StackPanel();
        var head = new WrapPanel();
        head.Children.Add(Text(item.Name, 14, Ink, FontWeights.SemiBold));
        head.Children.Add(Text(item.Id, 12, Secondary, null, new Thickness(8, 2, 8, 0)));
        head.Children.Add(Badge(item.Transport, SettingsTone.Gray));
        if (item.ManagedBy == "host_file") head.Children.Add(Badged(AppStrings.SettingsMcp_HostFile));
        else if (item.ManagedBy == "cli_config") head.Children.Add(Badged(AppStrings.SettingsMcp_CliConfig));
        else if (item.ManagedBy == "feature_setting") head.Children.Add(Badged(AppStrings.SettingsMcp_FeatureSetting));
        if (item.Status != "active") head.Children.Add(Badged(item.Status, SettingsTone.Orange));
        content.Children.Add(head);
        if (item.Summary.Length != 0) content.Children.Add(Text(item.Summary, 13, Ink, null, new Thickness(0, 6, 0, 0)));
        if (item.Harnesses.Length != 0) content.Children.Add(Text(string.Join(", ", item.Harnesses), 12, Secondary, null, new Thickness(0, 4, 0, 0)));
        if (item.Origin == "personal" && item.Editable)
        {
            var sure = confirming == item.Id;
            var delete = Command(sure ? AppStrings.SettingsMcp_DeleteConfirm : AppStrings.SettingsMcp_Delete, () =>
            {
                if (!sure) { confirming = item.Id; Render(); return; }
                _ = WriteAsync(() => McpInventory.DeleteAsync(workspace.Management.Api, item.Id, token));
            }, !working, primary: sure);
            delete.Margin = new Thickness(0, 8, 0, 0);
            content.Children.Add(delete);
        }
        var card = Card(content);
        card.Margin = new Thickness(0, 8, 0, 0);
        return card;
    }

    private static Border Badged(string text, SettingsTone tone = SettingsTone.Violet)
    {
        var badge = Badge(text, tone);
        badge.Margin = new Thickness(6, 0, 0, 0);
        return badge;
    }

    private StackPanel FormPanel()
    {
        stdioFields.Visibility = http ? Visibility.Collapsed : Visibility.Visible;
        httpFields.Visibility = http ? Visibility.Visible : Visibility.Collapsed;
        var panel = new StackPanel { Margin = new Thickness(0, 4, 0, 0) };
        var kind = new WrapPanel { Margin = new Thickness(0, 8, 0, 2) };
        kind.Children.Add(Command("stdio", () => { http = false; Render(); }, !working, primary: !http));
        kind.Children.Add(Command("http", () => { http = true; Render(); }, !working, primary: http));
        panel.Children.Add(kind);
        panel.Children.Add(form);
        var commands = new WrapPanel { Margin = new Thickness(0, 10, 0, 2) };
        commands.Children.Add(Command(AppStrings.SettingsMcp_Cancel, () => { formOpen = false; Render(); }, !working));
        commands.Children.Add(Command(AppStrings.SettingsMcp_Submit, () =>
        {
            McpAddition draft;
            try { draft = Draft(); }
            catch (FormatException error) { message = Explain(error); Render(); return; }
            _ = WriteAsync(() => McpInventory.AddAsync(workspace.Management.Api, draft, token), () => { formOpen = false; foreach (var box in new[] { idBox, nameBox, commandBox, argsBox, urlBox, envBox, headersBox }) box.Text = ""; });
        }, !working, primary: true));
        panel.Children.Add(commands);
        return panel;
    }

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
