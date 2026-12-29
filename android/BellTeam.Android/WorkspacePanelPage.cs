using Android.Webkit;
using Avalonia.Controls;
using BellTeam.Linux;
using AndroidWebView = Android.Webkit.WebView;

namespace BellTeam.Android;

// workspace-panel: the shared web panel (files, diff, preview, live browser) of the server in the system WebView. The shell only asks for the one-time ticket (WorkspacePanel.OpenAsync) and loads the address it returns;
// the panel session is the server's HttpOnly cookie in the WebView's cookie store, the same store the Access login uses.
public sealed class WorkspacePanelPage : Grid, IPageBack
{
    private readonly WebViewHost host = new();
    public WorkspacePanelPage(Uri address)
    {
        Children.Add(host);
        host.Created = view => { view.SetWebViewClient(new Client(address, this)); view.LoadUrl(address.AbsoluteUri); };
    }
    // True while the finished main frame is the panel with its own ×: the shell hides the page header then, and closes the page on that ×.
    public bool HeaderHidden { get; private set; }
    public event Action? HeaderChanged, CloseRequested;
    // Back walks the panel's own page history first; the page closes when there is none.
    public bool GoBack()
    {
        if (host.View is not { } view || !view.CanGoBack()) return false;
        view.GoBack(); return true;
    }
    // A link to another site opens in the system browser; the panel stays on the server's own pages.
    private sealed class Client(Uri address, WorkspacePanelPage page) : WebViewClient
    {
        private bool failed;
        public override void OnPageStarted(AndroidWebView? view, string? url, global::Android.Graphics.Bitmap? favicon) => failed = false;
        public override void OnReceivedError(AndroidWebView? view, IWebResourceRequest? request, WebResourceError? error) => failed |= request?.IsForMainFrame == true;
        public override void OnReceivedHttpError(AndroidWebView? view, IWebResourceRequest? request, WebResourceResponse? errorResponse) => failed |= request?.IsForMainFrame == true;
        // Judged on every main-frame load: a login page can end one with 200, and a same-origin link can replace the panel.
        public override void OnPageFinished(AndroidWebView? view, string? url)
        {
            var hidden = !failed && WorkspacePanel.HasClose(address) && Uri.TryCreate(url, UriKind.Absolute, out var at) && WorkspacePanel.IsPanel(at, address);
            if (hidden == page.HeaderHidden) return;
            page.HeaderHidden = hidden; page.HeaderChanged?.Invoke();
        }
        public override bool ShouldOverrideUrlLoading(AndroidWebView? view, IWebResourceRequest? request)
        {
            if (request?.Url?.ToString() is not { } target || !Uri.TryCreate(target, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")) return false;
            // The panel's × is a link to the close address: the main frame closes the page, a previewed HTML frame gets nothing.
            if (WorkspacePanel.HasClose(address) && WorkspacePanel.IsClose(uri, address)) { if (request.IsForMainFrame) page.CloseRequested?.Invoke(); return true; }
            if (uri.Host == address.Host && uri.Port == address.Port) return false;
            ExternalLink.Launch(uri); return true;
        }
    }
}
