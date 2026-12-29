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
    private readonly TextBlock status = new() { Text = AppStrings.Workspace_Opening, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(12), Foreground = SettingsUi.Muted };
    private bool started, closed;
    private Uri? panelOrigin;
    private Action? closeFrame;
    private UIElement? header;
    public WorkspacePanelWindow(Workspace workspace, string? botId, string? roomId, string? path, string? tab = null) : base(AppStrings.Workspace_Title)
    {
        this.workspace = workspace; this.botId = botId; this.roomId = roomId; this.path = path; this.tab = tab;
        Closed += (_, _) => { closed = true; browser.Dispose(); };
    }
    public override bool CanNavigateAway => true;
    public override FrameworkElement AsPage(Action close, bool keepActions = false)
    {
        base.AsPage(close, keepActions);
        closeFrame = close;
        var back = new Button { Content = AppStrings.EditorForm_CloseLabel_1, Margin = new Thickness(8), Padding = new Thickness(14, 4, 14, 4), HorizontalAlignment = HorizontalAlignment.Left };
        back.Click += (_, _) => close();
        var top = new DockPanel { LastChildFill = true }; DockPanel.SetDock(back, Dock.Left); top.Children.Add(back); top.Children.Add(status);
        header = top;
        var page = new DockPanel(); DockPanel.SetDock(top, Dock.Top); page.Children.Add(top); page.Children.Add(browser);
        browser.Loaded += async (_, _) => await OpenAsync();
        return page;
    }
    private static bool HasClose(Uri address) => address.Query.TrimStart('?').Split('&').Contains("close=1");
    private static bool SameOrigin(Uri left, Uri right) => Uri.Compare(left, right, UriComponents.SchemeAndServer, UriFormat.SafeUnescaped, StringComparison.OrdinalIgnoreCase) == 0;
    internal static bool IsPanel(Uri? page, Uri server) => page is not null && SameOrigin(page, server) && page.AbsolutePath == "/api/workspace/panel/" && HasClose(page);
    internal static bool IsClose(string address, Uri server) => Uri.TryCreate(address, UriKind.Absolute, out var target) && SameOrigin(target, server) && target.AbsolutePath == "/api/workspace/panel/close";
    private async Task OpenAsync()
    {
        if (started || closed) return;
        started = true;
        try
        {
            var address = await workspace.WorkspacePanelAsync(botId, path, Token, roomId, hostClose: closeFrame is not null);
            panelOrigin = address;
            var withClose = HasClose(address);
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
            browser.CoreWebView2.NavigationCompleted += (_, args) =>
            {
                status.Text = "";
                // Judged on every main-frame load (workspace README "App header"): a login page can end a load with 200, and a same-origin link can replace the panel.
                if (header is not null) header.Visibility = withClose && args.IsSuccess && args.HttpStatusCode < 400 && IsPanel(browser.Source, panelOrigin) ? Visibility.Collapsed : Visibility.Visible;
            };
            browser.CoreWebView2.ProcessFailed += (_, _) => { if (header is not null) header.Visibility = Visibility.Visible; };
            // The panel's × is a plain link to the close address: the main frame runs what the header's button ran, a frame (previewed HTML) gets nothing.
            browser.CoreWebView2.NavigationStarting += (_, args) =>
            {
                if (!withClose || !IsClose(args.Uri, panelOrigin)) return;
                args.Cancel = true;
                Dispatcher.BeginInvoke(() => { if (!closed) closeFrame?.Invoke(); });
            };
            browser.CoreWebView2.FrameNavigationStarting += (_, args) => { if (IsClose(args.Uri, panelOrigin)) args.Cancel = true; };
            browser.CoreWebView2.Navigate(address.AbsoluteUri);
        }
        catch (OperationCanceledException) when (closed || Token.IsCancellationRequested) { }
        catch (Exception error) { if (!closed) status.Text = AppStrings.Workspace_Failed(UserError.Text(error)); }
    }
}
