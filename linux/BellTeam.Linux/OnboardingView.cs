using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// Mac OnboardingView + AuthenticationInstructions: choose the first AI, authenticate it on the official site, then start the guide.
internal sealed class OnboardingView : StartupBackdrop, IDisposable
{
    // Segoe E72A.
    private const string ArrowRight = "M4,12 H20 M14,6 L20,12 L14,18";
    private readonly SetupApi api;
    private readonly Func<SetupState, Task> ready;
    private readonly Action changeServer;
    private readonly CancellationToken lifetime;
    private readonly StackPanel column = new();
    private readonly LiveTerminalPanel live;
    private readonly TextBox code = new() { PasswordChar = '•', PlaceholderText = LinuxStrings.OnboardingView_code_1, FontSize = 13, MaxWidth = 360, HorizontalAlignment = HorizontalAlignment.Left };
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(3) };
    private Window? window;
    private SetupState state;
    private bool busy, needsRefresh, reading, disposed;
    private string? writeError, readError;
    private int revision;
    public SetupState State => state;
    public string? ErrorText => writeError ?? readError;
    public bool Polling => timer.IsEnabled;
    public bool Busy => busy;
    public string CodeInput => code.Text ?? "";
    public OnboardingView(SetupApi api, SetupState initial, Func<SetupState, Task> ready, Action changeServer, CancellationToken lifetime = default)
    {
        this.api = api; live = new(SendText, SendKey); state = initial; this.ready = ready; this.changeServer = changeServer; this.lifetime = lifetime;
        Children.Add(Scroll(column, 560, new Thickness(28, 56, 28, 28)));
        AutomationProperties.SetName(code, LinuxStrings.OnboardingView_code_1); code.Name = "harness-auth-input";
        AttachedToVisualTree += (_, _) => { window = OwnerWindow.Of(this); if (window is not null) window.Deactivated += Deactivated; };
        DetachedFromVisualTree += (_, _) => { if (window is not null) window.Deactivated -= Deactivated; window = null; code.Clear(); live.Clear(); };
        // Mac: polls only while the app is active; the Linux window is the app.
        timer.Tick += async (_, _) => { if (OwnerWindow.IsActive(this)) await PollAsync(); };
        Render(); UpdatePolling();
    }
    // The pasted code leaves the field as soon as the window loses focus.
    private void Deactivated(object? sender, EventArgs args) { code.Clear(); live.Clear(); }
    public void Dispose() { disposed = true; timer.Stop(); code.Clear(); if (window is not null) window.Deactivated -= Deactivated; window = null; }
    private bool Locked => busy || needsRefresh || ErrorText is not null;

    private void Render()
    {
        (code.Parent as Panel)?.Children.Remove(code); (live.Parent as Panel)?.Children.Remove(live);
        column.Children.Clear();
        column.Children.Add(MacUi.Text(LinuxStrings.OnboardingView_Render_1, 34, BellTheme.Ink, FontWeight.Bold));
        column.Children.Add(MacUi.Text(LinuxStrings.OnboardingView_Render_2, 13, BellTheme.Muted, margin: new Thickness(0, 22, 0, 0)));
        if (state.Phase == "select_harness")
            foreach (var harness in state.Harnesses) { var card = HarnessCard(harness); card.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(card); }
        else
        {
            column.Children.Add(MacUi.Text(state.Harnesses.FirstOrDefault(harness => harness.Id == state.Harness)?.Name ?? LinuxStrings.OnboardingView_Render_3, 17, BellTheme.Ink, FontWeight.Bold, new Thickness(0, 22, 0, 0)));
            // a451: an AI that cannot run says so in the server's words and offers the install; the login follows once it can run.
            if (!HarnessCliInstall.Ready(state.Install))
            {
                column.Children.Add(MacUi.Text(state.Install!.Message, 13, BellTheme.Muted, margin: new Thickness(0, 22, 0, 0)));
                if (state.Install.CanPress) { var install = MacUi.Prominent(state.Install.ButtonLabel, () => _ = InstallAsync()); install.IsEnabled = !Locked; install.Name = "harness-install"; install.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(install); }
            }
            else if (state.Auth is { } auth)
            {
                column.Children.Add(MacUi.Text(Description(auth), 13, BellTheme.Muted, margin: new Thickness(0, 22, 0, 0)));
                column.Children.Add(Instructions(auth));
            }
            var start = MacUi.Prominent(LinuxStrings.OnboardingView_Render_4, () => _ = StartAsync()); start.IsEnabled = !Locked && HarnessCliInstall.Ready(state.Install) && state.Auth?.Status == "authenticated"; start.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(start);
            var refresh = MacUi.Bordered(LinuxStrings.OnboardingView_Render_5, () => _ = RefreshAsync()); refresh.IsEnabled = !busy; refresh.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(refresh);
            var menu = MacUi.Bordered(LinuxStrings.OnboardingView_Render_6, () => { }); menu.IsEnabled = !Locked; menu.Margin = new Thickness(0, 22, 0, 0); ChooseMenu(menu); column.Children.Add(menu);
        }
        if (busy) column.Children.Add(new Spinner(BellTheme.Secondary, 16) { HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 22, 0, 0) });
        if (ErrorText is { } error) column.Children.Add(MacUi.Text(error, 10, BellTheme.Red, margin: new Thickness(0, 22, 0, 0)));
        var server = MacUi.Bordered(LinuxStrings.ConnectView_ConnectView_5, changeServer); server.IsEnabled = !busy; server.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(server);
    }
    private static string Description(AuthenticationState auth) => auth.Status switch
    {
        "authenticated" => LinuxStrings.OnboardingView_Description_1, "blocked" => LinuxStrings.HarnessAuthenticationWindow_Render_5,
        "failed" => LinuxStrings.OnboardingView_Description_3, _ => LinuxStrings.OnboardingView_Description_4
    };
    private Button HarnessCard(HarnessOption harness)
    {
        var row = new DockPanel(); var arrow = Icons.Draw(ArrowRight, 16); DockPanel.SetDock(arrow, Dock.Right); row.Children.Add(arrow);
        row.Children.Add(MacUi.Text(harness.Name, 13, BellTheme.Ink, FontWeight.Bold));
        var button = MacUi.Bare(MacUi.Card(row, new Thickness(22)), () => _ = ChooseAsync(harness.Id), harness.Name); button.IsEnabled = !busy; return button;
    }
    // Mac Menu 「使うAIを変更」: a button that opens the list of AIs.
    private void ChooseMenu(Button button)
    {
        var menu = new MenuFlyout { Placement = PlacementMode.Bottom };
        foreach (var harness in state.Harnesses) { var item = new MenuItem { Header = harness.Name }; item.Click += (_, _) => _ = ChooseAsync(harness.Id); menu.Items.Add(item); }
        button.Flyout = menu;
    }

    // Mac AuthenticationInstructions: only what the observed stage can accept.
    private Control Instructions(AuthenticationState auth)
    {
        var panel = new StackPanel { Margin = new Thickness(0, 22, 0, 0) };
        if (auth.Terminal is { } terminal)
        {
            // The best-effort hints stay on top; the terminal below is the real login.
            if (Uri.TryCreate(auth.AuthUi?.Url ?? auth.Url, UriKind.Absolute, out var hint) && hint.Scheme == "https" && hint.UserInfo.Length == 0)
            {
                var open = MacUi.Link(LinuxStrings.OnboardingView_Instructions_1, () => MacUi.OpenUrl(hint, message => { writeError = message; Render(); })); open.Name = "harness-auth-link"; panel.Children.Add(open);
            }
            if (!string.IsNullOrEmpty(auth.AuthUi?.UserCode ?? auth.UserCode))
            {
                var shown = new TextBox { Classes = { "bare" }, Text = auth.AuthUi?.UserCode ?? auth.UserCode, IsReadOnly = true, FontFamily = BellTheme.Mono, FontSize = 15, Margin = new Thickness(0, 12, 0, 0), Name = "harness-auth-code" };
                AutomationProperties.SetName(shown, LinuxStrings.HarnessAuthenticationWindow_Render_11); panel.Children.Add(shown);
            }
            live.Margin = new Thickness(0, 12, 0, 0); live.Update(terminal, auth.CanType); panel.Children.Add(live); return panel;
        }
        if (auth.AuthUi is { } ui)
        {
            panel.Children.Add(MacUi.Text(ui.Title ?? "", 13, BellTheme.Ink, FontWeight.Bold));
            panel.Children.Add(MacUi.Text(ui.Message ?? "", 11, BellTheme.Ink, margin: new Thickness(0, 12, 0, 0)));
            if (ui.OfficialUrl is { } address)
            {
                var link = MacUi.Link(LinuxStrings.OnboardingView_Instructions_1, () => MacUi.OpenUrl(address, message => { writeError = message; Render(); })); link.Margin = new Thickness(0, 12, 0, 0);
                link.FontWeight = FontWeight.Normal; link.Name = "harness-auth-link"; panel.Children.Add(link);
            }
            else if (ui.Stage is "open_url" or "device_code" or "paste_code") panel.Children.Add(MacUi.Text(LinuxStrings.OnboardingView_Instructions_2, 10, BellTheme.Red, margin: new Thickness(0, 12, 0, 0)));
            if (!string.IsNullOrEmpty(ui.UserCode))
            {
                panel.Children.Add(MacUi.Text(LinuxStrings.HarnessAuthenticationWindow_Render_11, 10, margin: new Thickness(0, 12, 0, 0)));
                var shown = new TextBox { Classes = { "bare" }, Text = ui.UserCode, IsReadOnly = true, FontFamily = BellTheme.Mono, FontSize = 15, Margin = new Thickness(0, 12, 0, 0) };
                shown.Name = "harness-auth-code"; AutomationProperties.SetName(shown, LinuxStrings.HarnessAuthenticationWindow_Render_11); panel.Children.Add(shown);
            }
            if (ui.CanReply)
            {
                var locked = Locked;
                if (ui.Input == "authorization_code")
                {
                    code.Margin = new Thickness(0, 12, 0, 0); code.IsEnabled = !locked; panel.Children.Add(code);
                    var send = MacUi.Bordered(LinuxStrings.OnboardingView_Instructions_5, () => { var value = code.Text ?? ""; code.Clear(); _ = RespondAsync(ui, new { kind = "authorization_code", value }, value.Length != 0); });
                    send.IsEnabled = !locked && (code.Text ?? "").Length != 0; send.Margin = new Thickness(0, 12, 0, 0);
                    send.Name = "harness-auth-submit"; panel.Children.Add(send);
                    code.TextChanged -= UpdateSend; code.TextChanged += UpdateSend;
                    void UpdateSend(object? sender, TextChangedEventArgs args) => send.IsEnabled = !Locked && (code.Text ?? "").Length != 0;
                }
                else
                    foreach (var choice in ui.Choices ?? [])
                    {
                        var option = MacUi.Bordered(choice.Label, () => _ = RespondAsync(ui, new { kind = "choice", id = choice.Id }, true)); option.IsEnabled = !locked; option.Margin = new Thickness(0, 12, 0, 0);
                        option.Name = "harness-auth-choice-" + choice.Id; panel.Children.Add(option);
                    }
            }
            else if (ui.Input is not null) panel.Children.Add(MacUi.Text(LinuxStrings.OnboardingView_Instructions_6, 10, BellTheme.Red, margin: new Thickness(0, 12, 0, 0)));
        }
        else if (!string.IsNullOrEmpty(auth.Message)) panel.Children.Add(MacUi.Text(auth.Message, 11, BellTheme.Ink));
        return panel;
    }

    // A message of the app itself (not a server answer): shown as is.
    private sealed class Notice(string message) : Exception(message);
    private static string WriteFailure(Exception error) => error is BellApiException { Status: not null } ? error.Message : LinuxStrings.EditorWindow_RunAsync_1(error.Message);
    // Mac perform(): one operation at a time; a failure is shown, never resent.
    private async Task PerformAsync(Func<Task> action, bool read = false, bool authReply = false)
    {
        if (busy) return;
        busy = true; writeError = readError = null; revision++; Render();
        try { await action(); if (read) needsRefresh = false; }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Notice notice) { writeError = notice.Message; }
        catch (Exception error) { writeError = read ? error.Message : WriteFailure(error); if (authReply) needsRefresh = true; }
        finally { busy = false; revision++; }
        if (disposed) return;
        Render(); UpdatePolling();
    }
    private void Accept(SetupState next)
    {
        if (next.Auth is { Status: not ("waiting" or "authenticated" or "blocked" or "failed") }) throw new BellApiException(LinuxStrings.HarnessAuthenticationWindow_Render_8);
        if (next.Auth != state.Auth) code.Clear();
        var screenOnly = LiveTerminalPanel.OnlyScreenChanged(state.Auth, next.Auth);
        state = next;
        if (screenOnly && next.Auth is { Terminal: { } terminal } auth) live.Update(terminal, auth.CanType);
    }
    private Task SendText(string value, bool submit) => PerformAsync(async () => Accept(await api.InputAsync(value, null, lifetime, state.Auth?.SessionId, submit)));
    private Task SendKey(string key) => PerformAsync(async () => Accept(await api.InputAsync(null, key, lifetime, state.Auth?.SessionId)));
    private Task ChooseAsync(string harness) => PerformAsync(async () => Accept(await api.SelectAsync(harness, lifetime)));
    private Task InstallAsync() => PerformAsync(async () => Accept(await api.InstallAsync(lifetime)));
    private Task RefreshAsync() => PerformAsync(async () => Accept(await api.StatusAsync(lifetime)), read: true);
    // Mac startGuide: the server must report ready, then the app leaves onboarding.
    private Task StartAsync() => PerformAsync(async () =>
    {
        var next = await api.StartAsync(lifetime); Accept(next);
        if (next.Phase != "ready") throw new Notice(LinuxStrings.OnboardingView_StartAsync_1);
        await ready(next);
    });
    // Mac submitAuthResponse: the prompt must still be the one on screen, and a failed reply needs a status refresh before the next one.
    private Task RespondAsync(AuthenticationUi ui, object response, bool valid) => PerformAsync(async () =>
    {
        if (needsRefresh || state.Auth?.AuthUi != ui || !ui.CanReply || !valid) throw new Notice(LinuxStrings.OnboardingView_RespondAsync_1);
        Accept(await api.RespondAsync(ui, response, lifetime));
    }, authReply: true);

    // Every three seconds (every second with a live terminal) while the official authentication is open (InProgress) or the server is installing the AI.
    private bool Pending => state.Auth is { InProgress: true } || state.Install is { Busy: true } || state.Install?.State is "installing" or "checking";
    private void UpdatePolling()
    {
        if (!disposed && Pending) { timer.Interval = TimeSpan.FromSeconds(state.Auth?.Terminal is null ? 3 : 1); if (!timer.IsEnabled) timer.Start(); }
        else timer.Stop();
    }
    // A failed read is shown and the next success clears it; the polling itself goes on.
    internal async Task PollAsync()
    {
        if (disposed || busy || needsRefresh || reading || !Pending) return;
        reading = true; var seen = revision;
        try
        {
            var next = await api.StatusAsync(lifetime);
            if (seen != revision || busy || needsRefresh) return;
            var changed = readError is not null || next.Phase != state.Phase || next.Harness != state.Harness || (next.Auth != state.Auth && !LiveTerminalPanel.OnlyScreenChanged(state.Auth, next.Auth)) || next.Install != state.Install || !next.Harnesses.SequenceEqual(state.Harnesses);
            readError = null; Accept(next); if (changed) Render();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (BellApiException error) when (error.RequiresLogin) { if (seen == revision) { readError = error.Message; Render(); } timer.Stop(); return; }
        catch (Exception error) { if (seen == revision) { readError = error.Message; Render(); } }
        finally { reading = false; UpdatePolling(); }
    }
}
