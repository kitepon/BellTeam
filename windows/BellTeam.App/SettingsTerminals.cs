using BellTeam.Core;

namespace BellTeam.App;

// 設定「端末」: the registry list in the pane, a terminal's detail as a sub page. The editor and the host-key sheet open in the window's sheet.
public sealed partial class SettingsWindow
{
    private TerminalDetailView? terminalDetail;
    internal TerminalDetailView? TerminalDetail => terminalDetail;

    private async Task TerminalsPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Terminals);
        var model = workspace.Terminals;
        var list = new TerminalListView(model, OpenTerminal, () => OpenTerminalEditor());
        page.Children.Add(list);
        void Changed() => list.Render();
        model.Changed += Changed; token.Register(() => model.Changed -= Changed);
        await model.RefreshAsync(token);
    }

    internal void OpenTerminal(string id)
    {
        var view = new TerminalDetailView(workspace, id, lifetime?.Token ?? Token, openLogin: harness => _ = OpenTerminalLoginAsync(id, harness)); terminalDetail = view;
        ShowSubPage(id, view, Reopen);
        toolbarRight.Content = view.EditButton;
    }

    // The AI login of one harness on a registered terminal (a launch notice's button comes here too); going back returns to that terminal.
    internal async Task OpenTerminalLoginAsync(string terminalId, string harnessId)
    {
        try
        {
            if (selected != SettingsPage.Terminals || !inSubPage) await SelectAsync(SettingsPage.Terminals);
            // The terminal's list row carries the terms whether or not the terminal answers; a status read alone would leave the start without them.
            var rows = await new HarnessAuthenticationApi(workspace.Management.Api).ListAsync(Token, terminalId);
            var listed = rows.Harnesses.FirstOrDefault(row => row.Id == harnessId);
            var name = BotProfileText.HarnessName(harnessId) is var own && own != harnessId ? own : listed?.Name ?? harnessId;
            var option = new HarnessAuthenticationOption(harnessId, name, 0, null, StartTerms: listed?.StartTerms);
            await OpenLoginAsync(option, null, $"{option.Name} ({terminalId})", null, null, false, terminalId);
        }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        catch (Exception error) { workspace.ReportActionError(ErrorText(error)); }
    }

    private void OpenTerminalEditor()
    {
        if (AvatarHost.Of(pane) is not { } host) { workspace.ReportActionError(AppStrings.SettingsTerminals_OpenTerminalEditor_1); return; }
        var view = new TerminalEditorView(workspace, workspace.Terminals, null) { Closer = host.CloseSheet };
        host.OpenSheet(AppStrings.App_xaml_OnStartup_17, view);
    }
}
