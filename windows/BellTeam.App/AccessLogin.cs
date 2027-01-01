using System.IO;
using System.Net;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using BellTeam.Core;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.Wpf;

namespace BellTeam.App;

public sealed class DesktopAccess
{
    public string ProfileDirectory { get; }
    private readonly Func<string, Task<CoreWebView2Environment>> createEnvironment;
    public DesktopAccess(string? profileDirectory = null) : this(profileDirectory, directory => CoreWebView2Environment.CreateAsync(userDataFolder: directory)) { }
    internal DesktopAccess(string? profileDirectory, Func<string, Task<CoreWebView2Environment>> createEnvironment) { ProfileDirectory = profileDirectory ?? Path.Combine(SettingsStore.UserDirectory, "WebView2"); this.createEnvironment = createEnvironment; }
    public CookieContainer Cookies { get; } = new();
    public async Task RestoreAsync(Uri origin)
    {
        if (origin.Scheme != "https" || !Directory.Exists(ProfileDirectory)) return;
        await WithBrowserAsync(browser => CopyCookiesAsync(browser, origin));
    }
    public async Task SignOutAsync()
    {
        AccessCookies.Clear(Cookies);
        if (Directory.Exists(ProfileDirectory)) await WithBrowserAsync(browser => { browser.CookieManager.DeleteAllCookies(); return Task.CompletedTask; });
    }
    private async Task WithBrowserAsync(Func<CoreWebView2, Task> operation)
    {
        try
        {
            using var source = new HwndSource(new HwndSourceParameters(AppStrings.AccessLogin_WithBrowserAsync_1) { Width = 1, Height = 1, WindowStyle = unchecked((int)0x80000000), ExtendedWindowStyle = 0x08000000 });
            var environment = await createEnvironment(ProfileDirectory);
            var controller = await environment.CreateCoreWebView2ControllerAsync(source.Handle);
            try { controller.IsVisible = false; await operation(controller.CoreWebView2); }
            finally { controller.Close(); }
            }
        catch (Exception) { throw new BellApiException(AppStrings.AccessLogin_WithBrowserAsync_2); }
    }
    public async Task<bool> CopyCookiesAsync(CoreWebView2 browser, Uri origin)
    {
        var cookies = await browser.CookieManager.GetCookiesAsync(origin.AbsoluteUri);
        AccessCookies.Replace(Cookies, origin, cookies.Select(cookie => new Cookie(cookie.Name, cookie.Value, cookie.Path, cookie.Domain) { HttpOnly = cookie.IsHttpOnly, Secure = cookie.IsSecure, Expires = cookie.IsSession ? DateTime.MinValue : cookie.Expires }));
        return Cookies.GetCookies(origin).Cast<Cookie>().Any(cookie => cookie.Name == "CF_Authorization" && !cookie.Expired);
    }
}

// The WebView2 login page of the 「ログイン」 sheet. Disposing it releases WebView2; the profile folder keeps the login for the next start.
public sealed class AccessLoginView : DockPanel, IDisposable
{
    private readonly WebView2 browser = new();
    private readonly TextBlock status = new() { Text = AppStrings.AccessLogin_status_1, TextWrapping = TextWrapping.Wrap, Margin = new Thickness(12) };
    private readonly OneSend check = new();
    private bool closed;
    private bool started;
    private readonly DesktopAccess access;
    private readonly Uri origin;
    private readonly Action loggedIn;
    private readonly CancellationTokenSource lifetime = new();
    public AccessLoginView(DesktopAccess access, Uri origin, Action loggedIn)
    {
        this.access = access; this.origin = origin; this.loggedIn = loggedIn;
        SetDock(status, Dock.Bottom); Children.Add(status); Children.Add(browser);
        Loaded += async (_, _) =>
        {
            if (started || closed) return;
            started = true;
            try
            {
                if (origin.Scheme != "https") throw new BellApiException(AppStrings.AccessLogin_AccessLoginView_1);
                var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: access.ProfileDirectory);
                if (closed) return;
                await browser.EnsureCoreWebView2Async(environment);
                if (closed) return;
                browser.CoreWebView2.NavigationCompleted += async (_, _) => await CheckAsync();
                browser.CoreWebView2.NewWindowRequested += (_, args) => { args.Handled = true; browser.CoreWebView2.Navigate(args.Uri); };
                browser.CoreWebView2.Navigate(new Uri(origin, "api/session").AbsoluteUri);
                status.Text = AppStrings.AccessLogin_AccessLoginView_2;
            }
            catch (Exception) { if (!closed) status.Text = AppStrings.AccessLogin_AccessLoginView_3; }
        };
    }
    public void Dispose() { if (closed) return; closed = true; lifetime.Cancel(); lifetime.Dispose(); browser.Dispose(); }
    private async Task CheckAsync()
    {
        if (check.Sending || closed) return;
        check.Begin();
        try
        {
            if (!await access.CopyCookiesAsync(browser.CoreWebView2, origin) || closed) return;
            using var api = AppLanguage.Api(origin, access.Cookies);
            var session = await api.GetAsync<SessionInfo>("/api/session", lifetime.Token);
            if (session.Authenticated && !closed) loggedIn();
        }
        catch (BellApiException error) when (error.RequiresLogin) { }
        catch (Exception) { if (!closed) status.Text = AppStrings.AccessLogin_CheckAsync_1; }
        finally { check.End(); }
    }
}
