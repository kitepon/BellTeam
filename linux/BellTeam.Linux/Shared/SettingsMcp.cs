using System.Net;
using System.Text.Json.Nodes;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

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

// Same behaviour as the Windows view (windows-architecture.md "MCP in Settings"): the list on screen is always what the server holds, so every write is followed by a read.
internal sealed class McpInventoryView : StackPanel
{
    private readonly LinuxWorkspace workspace;
    private readonly CancellationToken token;
    private readonly Action<bool> setBusy;
    private readonly StackPanel form = new();
    private readonly TextBox idBox, nameBox, commandBox, argsBox, urlBox, envBox, headersBox;
    private readonly StackPanel stdioFields = new(), httpFields = new();
    private McpInventoryRecord? record;
    private string? readError, message, confirming;
    private bool formOpen, http;
    // mcp-page.machine.json: what the read and the write of this page are doing.
    private readonly StateMachineRunner page = new(LinuxMachines.Load("mcp-page"));
    private bool Reading => page.Value["read"]!.GetValue<string>() == "reading";
    private bool Working => page.Value["write"]!.GetValue<string>() == "working";
    private int failures;
    private CancellationTokenSource? retryPause;

    public McpInventoryView(LinuxWorkspace workspace, CancellationToken token, Action<bool> setBusy)
    {
        this.workspace = workspace; this.token = token; this.setBusy = setBusy;
        // The form is built once: toggling the transport only hides a group, so typed text survives every redraw.
        (var idField, idBox) = Field(LinuxStrings.SettingsMcp_FieldId, "");
        (var nameField, nameBox) = Field(LinuxStrings.SettingsMcp_FieldName, "");
        (var commandField, commandBox) = Field(LinuxStrings.SettingsMcp_FieldCommand, "");
        (var argsField, argsBox) = Field(LinuxStrings.SettingsMcp_FieldArgs, "", multiline: true, minHeight: 56);
        (var envField, envBox) = Field(LinuxStrings.SettingsMcp_FieldEnv, "", multiline: true, minHeight: 56);
        (var urlField, urlBox) = Field(LinuxStrings.SettingsMcp_FieldUrl, "");
        (var headersField, headersBox) = Field(LinuxStrings.SettingsMcp_FieldHeaders, "", multiline: true, minHeight: 56);
        foreach (var field in new[] { commandField, argsField, envField }) stdioFields.Children.Add(Spaced(Card(field)));
        foreach (var field in new[] { urlField, headersField }) httpFields.Children.Add(Spaced(Card(field)));
        form.Children.Add(Spaced(Card(idField))); form.Children.Add(Spaced(Card(nameField)));
        form.Children.Add(stdioFields); form.Children.Add(httpFields);
    }

    private static Border Spaced(Border card) { card.Margin = new Thickness(0, 6, 0, 0); return card; }

    public Task LoadAsync() => ReadAsync();

    // A failed read retries on the capped backoff until it works (client rule); a refusal (sign-in / owner / old server) does not.
    private async Task ReadAsync()
    {
        if (Reading || token.IsCancellationRequested) return;
        retryPause?.Cancel();
        readError = null;
        page.Send("READ");
        Render();
        var outcome = "DONE";
        try
        {
            record = await McpInventory.ReadAsync(workspace.Management.Api, token);
            token.ThrowIfCancellationRequested();
            failures = 0;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (BellApiException error) when (error.Status is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden) { readError = LinuxStrings.SettingsMcp_Denied; outcome = "REFUSED"; }
        catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound) { readError = LinuxStrings.SettingsMcp_NotFound; outcome = "REFUSED"; }
        catch (Exception error) { readError = LinuxStrings.SettingsMcp_ReadFailed(UserError.Text(error)); outcome = "FAILED"; }
        if (token.IsCancellationRequested) return;
        page.Send(outcome);
        Render();
        if (outcome == "FAILED") _ = RetryAsync();
    }

    private async Task RetryAsync()
    {
        using var pause = CancellationTokenSource.CreateLinkedTokenSource(token);
        retryPause = pause;
        try { await workspace.RetryDelayAsync(failures++, pause.Token); }
        catch (OperationCanceledException) when (pause.IsCancellationRequested) { return; }
        finally { if (retryPause == pause) retryPause = null; }
        await ReadAsync();
    }

    private async Task WriteAsync(Func<Task> write, Action? done = null)
    {
        if (Working || token.IsCancellationRequested) return;
        page.Send("WRITE"); message = null; confirming = null; setBusy(true); Render();
        try { await write(); token.ThrowIfCancellationRequested(); done?.Invoke(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { setBusy(false); return; }
        catch (Exception error) { message = Explain(error); }
        page.Send("WRITTEN"); setBusy(false);
        if (token.IsCancellationRequested) return;
        try { record = await McpInventory.ReadAsync(workspace.Management.Api, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { message ??= LinuxStrings.SettingsMcp_ReadFailed(UserError.Text(error)); }
        Render();
    }

    private static string Explain(Exception error) => error switch
    {
        FormatException line => LinuxStrings.SettingsMcp_BadLine(line.Message),
        BellApiException { Code: "MCP_ID_RESERVED" } => LinuxStrings.SettingsMcp_Reserved,
        BellApiException { Code: "MCP_ID_CONFLICT" } => LinuxStrings.SettingsMcp_Conflict,
        BellApiException { Code: "MCP_NOT_EDITABLE" } => LinuxStrings.SettingsMcp_NotEditable,
        BellApiException { Code: "MCP_NOT_FOUND" } => LinuxStrings.SettingsMcp_Gone,
        BellApiException { Code: "MCP_INVENTORY_OWNER_REQUIRED" } => LinuxStrings.SettingsMcp_Denied,
        BellApiException { Status: HttpStatusCode.BadRequest or HttpStatusCode.UnprocessableEntity or HttpStatusCode.RequestEntityTooLarge } bad => LinuxStrings.SettingsMcp_Invalid(bad.Message),
        _ => EditorText.Failure(error)
    };

    private McpAddition Draft() => http
        ? new(idBox.Text?.Trim() ?? "", nameBox.Text?.Trim() ?? "", "http", Url: urlBox.Text?.Trim() ?? "", Headers: McpInventory.Pairs(headersBox.Text ?? "", ':'))
        : new(idBox.Text?.Trim() ?? "", nameBox.Text?.Trim() ?? "", "stdio", Command: commandBox.Text?.Trim() ?? "", Args: McpInventory.Lines(argsBox.Text ?? ""), Env: McpInventory.Pairs(envBox.Text ?? "", '='));

    private void Render()
    {
        Children.Clear();
        Children.Add(Text(LinuxStrings.SettingsMcp_Intro, 14, Secondary, null, new Thickness(0, 0, 0, 12)));
        if (readError is not null) Children.Add(Banner(readError));
        if (Reading) Children.Add(Text(LinuxStrings.SettingsMcp_Loading, 13, Secondary));
        if (!Reading && readError is not null) Children.Add(Command(LinuxStrings.SettingsRatchetRules_Retry, () => _ = ReadAsync()));
        if (record is null) return;

        if (record.Sync.State == McpInventory.ApplyFailed)
        {
            Children.Add(Banner(record.Sync.Error is { Length: > 0 } why ? LinuxStrings.SettingsMcp_SyncFailed(why) : LinuxStrings.SettingsMcp_SyncFailedPlain));
            Children.Add(Command(LinuxStrings.SettingsMcp_Resync, () => _ = WriteAsync(() => McpInventory.SyncAsync(workspace.Management.Api, token)), !Working));
        }
        if (message is not null) Children.Add(Banner(message));
        if (Working) Children.Add(Text(LinuxStrings.SettingsMcp_Working, 13, Secondary));

        Children.Add(Section(LinuxStrings.SettingsMcp_CommercialHeader, record.Items.Where(item => item.Origin == "commercial")));
        Children.Add(Section(LinuxStrings.SettingsMcp_PersonalHeader, record.Items.Where(item => item.Origin != "commercial"), LinuxStrings.SettingsMcp_PersonalNone));
        if (formOpen) Children.Add(FormPanel());
        else Children.Add(Command(LinuxStrings.SettingsMcp_Add, () => { formOpen = true; Render(); }, !Working, primary: true));
        Children.Add(Text(LinuxStrings.SettingsMcp_Note, 12, Secondary, null, new Thickness(0, 12, 0, 0)));
    }

    private StackPanel Section(string header, IEnumerable<McpItem> items, string? none = null)
    {
        var section = new StackPanel { Margin = new Thickness(0, 6, 0, 8) };
        section.Children.Add(Text(header, 16, Ink, FontWeight.SemiBold));
        var any = false;
        foreach (var item in items) { any = true; section.Children.Add(ItemCard(item)); }
        if (!any && none is not null) section.Children.Add(Text(none, 13, Secondary, null, new Thickness(0, 6, 0, 0)));
        return section;
    }

    private Border ItemCard(McpItem item)
    {
        var content = new StackPanel();
        var head = new WrapPanel();
        head.Children.Add(Text(item.Name, 14, Ink, FontWeight.SemiBold));
        head.Children.Add(Text(item.Id, 12, Secondary, null, new Thickness(8, 2, 8, 0)));
        head.Children.Add(Badge(item.Transport, SettingsTone.Gray));
        if (item.ManagedBy == "host_file") head.Children.Add(Badged(LinuxStrings.SettingsMcp_HostFile));
        else if (item.ManagedBy == "cli_config") head.Children.Add(Badged(LinuxStrings.SettingsMcp_CliConfig));
        else if (item.ManagedBy == "feature_setting") head.Children.Add(Badged(LinuxStrings.SettingsMcp_FeatureSetting));
        if (item.Status != "active") head.Children.Add(Badged(item.Status, SettingsTone.Orange));
        content.Children.Add(head);
        if (item.Summary.Length != 0) content.Children.Add(Text(item.Summary, 13, Ink, null, new Thickness(0, 6, 0, 0)));
        if (item.Harnesses.Length != 0) content.Children.Add(Text(string.Join(", ", item.Harnesses), 12, Secondary, null, new Thickness(0, 4, 0, 0)));
        if (item.Origin == "personal" && item.Editable)
        {
            var sure = confirming == item.Id;
            var delete = Command(sure ? LinuxStrings.SettingsMcp_DeleteConfirm : LinuxStrings.SettingsMcp_Delete, () =>
            {
                if (!sure) { confirming = item.Id; Render(); return; }
                _ = WriteAsync(() => McpInventory.DeleteAsync(workspace.Management.Api, item.Id, token));
            }, !Working, primary: sure);
            delete.Margin = new Thickness(0, 8, 0, 0);
            content.Children.Add(delete);
        }
        return Spaced(Card(content));
    }

    private static Border Badged(string text, SettingsTone tone = SettingsTone.Violet)
    {
        var badge = Badge(text, tone);
        badge.Margin = new Thickness(6, 0, 0, 0);
        return badge;
    }

    private StackPanel FormPanel()
    {
        stdioFields.IsVisible = !http; httpFields.IsVisible = http;
        var panel = new StackPanel { Margin = new Thickness(0, 4, 0, 0) };
        var kind = new WrapPanel { Margin = new Thickness(0, 8, 0, 2) };
        kind.Children.Add(Command("stdio", () => { http = false; Render(); }, !Working, primary: !http));
        kind.Children.Add(Command("http", () => { http = true; Render(); }, !Working, primary: http));
        panel.Children.Add(kind);
        if (form.Parent is Panel old) old.Children.Remove(form);
        panel.Children.Add(form);
        var commands = new WrapPanel { Margin = new Thickness(0, 10, 0, 2) };
        commands.Children.Add(Command(LinuxStrings.SettingsMcp_Cancel, () => { formOpen = false; Render(); }, !Working));
        commands.Children.Add(Command(LinuxStrings.SettingsMcp_Submit, () =>
        {
            McpAddition draft;
            try { draft = Draft(); }
            catch (FormatException error) { message = Explain(error); Render(); return; }
            _ = WriteAsync(() => McpInventory.AddAsync(workspace.Management.Api, draft, token), () => { formOpen = false; foreach (var box in new[] { idBox, nameBox, commandBox, argsBox, urlBox, envBox, headersBox }) box.Text = ""; });
        }, !Working, primary: true));
        panel.Children.Add(commands);
        return panel;
    }

    private static Button Command(string label, Action action, bool enabled = true, bool primary = false)
    {
        var button = Capsule(label, primary ? Violet : Fill, primary ? Brushes.White : Violet, 8);
        button.HorizontalAlignment = HorizontalAlignment.Left;
        button.Margin = new Thickness(0, 0, 7, 5);
        button.IsEnabled = enabled;
        button.Click += (_, _) => action();
        return button;
    }
}
