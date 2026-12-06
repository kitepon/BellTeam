using System.Text.RegularExpressions;
using BellTeam.Core;

namespace BellTeam.Linux;

// workspace-panel (docs/architecture/modules/workspace): the app asks for the 30 s one-time ticket and opens the panel the server serves; the panel session is the server's cookie.
// Linux hands the address to the default browser; Android sets Show once at start to open it in a WebView page.
public static class WorkspacePanel
{
    public static Action<Uri> Show { get; set; } = ExternalLink.Launch;
    // At least two segments, so "/tmp" and URL tails ("https://host/a/b": the slash follows a word or a slash) stay text; a segment never ends in a dot, so a closing "." is not part of the path (same rule as the Windows MarkdownView).
    public static readonly Regex ServerPath = new(@"(?<![\w/:.~-])(?:/[\w.@+~-]*[\w@+~-]){2,}", RegexOptions.Compiled);
    // A member conversation opens the panel on that member's workspace; a room sends roomId and the server gathers its members; a path clicked in a message follows the open conversation.
    public static async Task OpenAsync(LinuxWorkspace workspace, string? path)
    {
        if (!workspace.Connected) return;
        var target = workspace.Selected?.Target;
        var botId = target is { IsRoom: false } ? target.Id : null;
        var roomId = target is { IsRoom: true } ? target.Id : null;
        try { Show(await workspace.WorkspacePanelAsync(botId, path, workspace.ConnectionToken, roomId)); }
        catch (OperationCanceledException) when (workspace.ConnectionToken.IsCancellationRequested) { }
        catch (Exception error) { workspace.ReportActionError(LinuxStrings.Workspace_Failed(UserError.Text(error))); }
    }
}
