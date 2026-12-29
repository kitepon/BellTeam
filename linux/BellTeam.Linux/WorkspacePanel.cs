using System.Text.RegularExpressions;
using BellTeam.Core;

namespace BellTeam.Linux;

// workspace-panel (docs/architecture/modules/workspace): the app asks for the 30 s one-time ticket and opens the panel the server serves; the panel session is the server's cookie.
// Linux hands the address to the default browser; Android sets Show once at start to open it in a WebView page.
public static class WorkspacePanel
{
    public static Action<Uri> Show { get; set; } = ExternalLink.Launch;
    // Set with Show by a shell that embeds the panel: it asks the panel to draw the × (close=1) and drops its own header (workspace README "App frames").
    public static bool HostsClose { get; set; }
    public static bool HasClose(Uri address) => address.Query.TrimStart('?').Split('&').Contains("close=1");
    private static bool OnPath(Uri target, Uri server, string path) => Uri.Compare(target, server, UriComponents.SchemeAndServer, UriFormat.SafeUnescaped, StringComparison.OrdinalIgnoreCase) == 0 && target.AbsolutePath == path;
    public static bool IsPanel(Uri page, Uri server) => OnPath(page, server, "/api/workspace/panel/") && HasClose(page);
    public static bool IsClose(Uri target, Uri server) => OnPath(target, server, "/api/workspace/panel/close");
    // Set once the panel was shown. Android clears it when its window closes; Linux hands the address to the browser and cannot see it close, so Linux auto-opens once per run.
    // shortcut: no close signal from the external browser, upgrade when the panel reports its own close to the app.
    public static bool IsOpen { get; set; }
    // Conversations (Bot or room id) whose panel the user left open: returning to one reopens it; closing the panel by hand forgets it.
    // shortcut: kept in memory for this run, upgrade when the Owner wants it to survive an app restart.
    private static readonly HashSet<string> Remembered = [];
    public static string? ShownFor { get; private set; }
    public static void Closed(string? key, bool byUser) { IsOpen = false; if (byUser && key is not null) Remembered.Remove(key); }
    public static Task RestoreAsync(LinuxWorkspace workspace) => !IsOpen && workspace.Selected?.Target.Id is { } id && Remembered.Contains(id) ? OpenAsync(workspace, null) : Task.CompletedTask;
    // A Bot's browser sessions went 0 -> 1 while the user views that Bot (or a room with it): open the panel on the Browser tab unless it is already open (same rule as the Windows window).
    public static void AutoOpenBrowser(LinuxWorkspace workspace) => workspace.BrowserSessionOpened += opened => Avalonia.Threading.Dispatcher.UIThread.Post(() =>
    {
        if (IsOpen || !opened.FirstForBot || opened.OwnerBotId is not { } bot) return;
        if (workspace.Selected is { Target.IsRoom: false } entry ? entry.Target.Id == bot : workspace.Selected?.Room?.MemberIds.Contains(bot) == true) _ = OpenAsync(workspace, null, browser: true);
    });
    // A member conversation opens the panel on that member's workspace; a room sends roomId and the server gathers its members; a path clicked in a message follows the open conversation.
    public static async Task OpenAsync(LinuxWorkspace workspace, string? path, bool browser = false)
    {
        if (!workspace.Connected) return;
        var target = workspace.Selected?.Target;
        var botId = target is { IsRoom: false } ? target.Id : null;
        var roomId = target is { IsRoom: true } ? target.Id : null;
        try
        {
            var address = await workspace.WorkspacePanelAsync(botId, path, workspace.ConnectionToken, roomId, hostClose: HostsClose);
            // tab=browser rides the ticket redirect and focuses the Browser tab at load.
            ShownFor = target?.Id; if (ShownFor is not null) Remembered.Add(ShownFor);
            Show(browser ? new Uri(address.AbsoluteUri + (address.Query.Length == 0 ? "?" : "&") + "tab=browser") : address); IsOpen = true;
        }
        catch (OperationCanceledException) when (workspace.ConnectionToken.IsCancellationRequested) { }
        catch (Exception error) { workspace.ReportActionError(LinuxStrings.Workspace_Failed(UserError.Text(error))); }
    }
}
