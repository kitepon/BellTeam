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
        host.Created = view => { view.SetWebViewClient(new Client(address)); view.LoadUrl(address.AbsoluteUri); };
    }
    // Back walks the panel's own page history first; the page closes when there is none.
    public bool GoBack()
    {
        if (host.View is not { } view || !view.CanGoBack()) return false;
        view.GoBack(); return true;
    }
    // A link to another site opens in the system browser; the panel stays on the server's own pages.
    private sealed class Client(Uri address) : WebViewClient
    {
        public override bool ShouldOverrideUrlLoading(AndroidWebView? view, IWebResourceRequest? request)
        {
            if (request?.Url?.ToString() is not { } target || !Uri.TryCreate(target, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https")) return false;
            if (uri.Host == address.Host && uri.Port == address.Port) return false;
            ExternalLink.Launch(uri); return true;
        }
    }
}
