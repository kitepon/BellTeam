using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using BellTeam.Core;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace BellTeam.App;

// workspace-panel: the shared web panel (files, diff, preview, live browser) of the server in a WebView2. The app only asks for the one-time ticket and opens the path it returns;
// the panel session is the server's HttpOnly cookie, kept in the same WebView2 profile folder as the Access login.
public sealed class WorkspacePanelWindow : EditorWindow
{
    private readonly Workspace workspace;
    private readonly string? botId, roomId, path, tab;
    private readonly WebView2 browser = new();
    private readonly TextBlock status = new() { Text = AppStrings.Workspace_Opening, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(12), Foreground = System.Windows.Media.Brushes.SlateGray };
    private bool started, closed;
    public WorkspacePanelWindow(Workspace workspace, string? botId, string? roomId, string? path, string? tab = null) : base(AppStrings.Workspace_Title)
    {
        this.workspace = workspace; this.botId = botId; this.roomId = roomId; this.path = path; this.tab = tab;
        Closed += (_, _) => { closed = true; browser.Dispose(); };
    }
    public override bool CanNavigateAway => true;
    public override FrameworkElement AsPage(Action close, bool keepActions = false)
    {
        base.AsPage(close, keepActions);
        var back = new Button { Content = AppStrings.EditorForm_CloseLabel_1, Margin = new Thickness(8), Padding = new Thickness(14, 4, 14, 4), HorizontalAlignment = HorizontalAlignment.Left };
        back.Click += (_, _) => close();
        var top = new DockPanel { LastChildFill = true }; DockPanel.SetDock(back, Dock.Left); top.Children.Add(back); top.Children.Add(status);
        var page = new DockPanel(); DockPanel.SetDock(top, Dock.Top); page.Children.Add(top); page.Children.Add(browser);
        browser.Loaded += async (_, _) => await OpenAsync();
        return page;
    }
    private async Task OpenAsync()
    {
        if (started || closed) return;
        started = true;
        try
        {
            var address = await workspace.WorkspacePanelAsync(botId, path, Token, roomId);
            if (tab is not null) address = new Uri(address.AbsoluteUri + (address.Query.Length > 0 ? "&" : "?") + "tab=" + Uri.EscapeDataString(tab)); // the ticket redirect carries it to the panel
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: Path.Combine(SettingsStore.UserDirectory, "WebView2"));
            if (closed) return;
            await browser.EnsureCoreWebView2Async(environment);
            if (closed) return;
            // A link to another site opens in the default browser; the panel stays on the server's own pages.
            browser.CoreWebView2.NewWindowRequested += (_, args) =>
            {
                args.Handled = true;
                if (Uri.TryCreate(args.Uri, UriKind.Absolute, out var target) && target.Scheme is "http" or "https") Process.Start(new ProcessStartInfo(target.AbsoluteUri) { UseShellExecute = true });
            };
            browser.CoreWebView2.NavigationCompleted += (_, _) => status.Text = "";
            browser.CoreWebView2.Navigate(address.AbsoluteUri);
        }
        catch (OperationCanceledException) when (closed || Token.IsCancellationRequested) { }
        catch (Exception error) { if (!closed) status.Text = AppStrings.Workspace_Failed(UserError.Text(error)); }
    }
}
