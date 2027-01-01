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
    private readonly Func<string, Task>? saveKey;
    private readonly TextBox apiKey = new() { PasswordChar = '•', Padding = new Thickness(10, 8), FontSize = 16 };
    private readonly CancellationToken lifetime;
    private readonly StackPanel column = new();
    private readonly GuidedAuthPanel guided;
    // The AI whose card was pressed (preparing), and the one waiting for the dedicated-account confirmation.
    private string? selecting, confirming;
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
    public OnboardingView(SetupApi api, SetupState initial, Func<SetupState, Task> ready, Action changeServer, CancellationToken lifetime = default, Func<string, Task>? saveKey = null)
    {
        this.api = api; state = initial;
        guided = new(address => MacUi.OpenUrl(address, Fail), (ui, response) => _ = RespondAsync(ui, response), SendText, SendKey, Fail); this.ready = ready; this.saveKey = saveKey; this.changeServer = changeServer; this.lifetime = lifetime;
        Children.Add(Scroll(column, 560, new Thickness(28, 56, 28, 28)));
        AttachedToVisualTree += (_, _) => { window = OwnerWindow.Of(this); if (window is not null) window.Deactivated += Deactivated; };
        DetachedFromVisualTree += (_, _) => { if (window is not null) window.Deactivated -= Deactivated; window = null; ClearSecrets(); };
        // Mac: polls only while the app is active; the Linux window is the app.
        timer.Tick += async (_, _) => { if (OwnerWindow.IsActive(this)) await PollAsync(); };
        Render(); UpdatePolling();
    }
    // The pasted code leaves the field as soon as the window loses focus.
    private void Deactivated(object? sender, EventArgs args) => ClearSecrets();
    private void ClearSecrets() { guided.Clear(); apiKey.Text = ""; }
    private void Fail(string message) { writeError = message; Render(); }
    public void Dispose() { disposed = true; timer.Stop(); ClearSecrets(); if (window is not null) window.Deactivated -= Deactivated; window = null; }
    private bool Locked => busy || needsRefresh || ErrorText is not null;

    private void Render()
    {
        (guided.Parent as Panel)?.Children.Remove(guided);
        (apiKey.Parent as Panel)?.Children.Remove(apiKey);
        column.Children.Clear();
        if (state.Phase == "select_harness")
        {
            column.Children.Add(MacUi.Text(LinuxStrings.OnboardingView_Render_1, 34, BellTheme.Ink, FontWeight.Bold));
            column.Children.Add(Wrapped(LinuxStrings.OnboardingView_Render_2, 13, BellTheme.Muted));
            foreach (var harness in state.Harnesses) { var card = HarnessCard(harness); card.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(card); }
            if (confirming is { } id) column.Children.Add(Confirmation(id));
        }
        else
        {
            var name = state.Harnesses.FirstOrDefault(harness => harness.Id == state.Harness)?.Name ?? LinuxStrings.OnboardingView_Render_3;
            var header = new DockPanel();
            var menu = MacUi.Bordered(LinuxStrings.OnboardingView_SwitchAi, () => { }); menu.IsEnabled = !Locked; menu.VerticalAlignment = VerticalAlignment.Center; menu.Name = "setup-switch-ai"; ChooseMenu(menu);
            DockPanel.SetDock(menu, Dock.Right); header.Children.Add(menu);
            header.Children.Add(Wrapped(LinuxStrings.OnboardingView_SignInTo(name), 22, BellTheme.Ink, FontWeight.Bold, 0));
            column.Children.Add(header);
            // a451: an AI that cannot run says so in the server's words and offers the install; the login follows once it can run.
            if (!HarnessCliInstall.Ready(state.Install)) column.Children.Add(InstallCard(state.Install!));
            else if (state.Auth is { } auth)
            {
                if (auth.Status == "authenticated") column.Children.Add(Completion());
                else
                {
                    guided.PastesAddress = state.Harness == SeatControlApi.OpenCodeId;
                    // On "blocked" the two ways replace the server's sentence, which speaks to apps without them; on "failed" the reason stays above.
                    if (!(state.OffersTerms && auth.Status == "blocked"))
                    {
                        if (Lead(auth) is { } lead && !(guided.PastesAddress && auth.AuthUi?.Stage == "paste_code")) column.Children.Add(Wrapped(lead, 13, BellTheme.Muted));
                        guided.Margin = new Thickness(0, 18, 0, 0); guided.Update(auth, !Locked, !needsRefresh); column.Children.Add(guided);
                    }
                    if (state.OffersTerms) { column.Children.Add(KeyWay()); column.Children.Add(TrialWay()); }
                }
            }
            var refresh = MacUi.Bordered(LinuxStrings.OnboardingView_Render_5, () => _ = RefreshAsync()); refresh.IsEnabled = !busy; refresh.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(refresh);
        }
        if (busy && selecting is null) column.Children.Add(new Spinner(BellTheme.Secondary, 16) { HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 22, 0, 0) });
        if (ErrorText is { } error) column.Children.Add(Wrapped(error, 12, BellTheme.Red));
        var server = MacUi.Bordered(LinuxStrings.ConnectView_ConnectView_5, changeServer); server.IsEnabled = !busy; server.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(server);
    }
    private static TextBlock Wrapped(string text, double size, IBrush color, FontWeight weight = FontWeight.Normal, double top = 22)
    {
        var block = MacUi.Text(text, size, color, weight, new Thickness(0, top, 0, 0)); block.TextWrapping = TextWrapping.Wrap; return block;
    }
    private static string? Lead(AuthenticationState auth) => auth.Status switch
    {
        "blocked" when auth.AuthUi is null && auth.Terminal is null => LinuxStrings.HarnessAuthenticationWindow_Render_5,
        "failed" => LinuxStrings.OnboardingView_Description_3,
        _ => auth.AuthUi?.Stage switch
        {
            "paste_code" => LinuxStrings.OnboardingView_LeadPaste, "device_code" => LinuxStrings.OnboardingView_LeadDevice,
            "open_url" or "waiting" => LinuxStrings.OnboardingView_LeadOpen, "select" => LinuxStrings.OnboardingView_LeadSelect,
            _ => null
        }
    };
    private Control InstallCard(HarnessCliInstall install)
    {
        var box = new StackPanel { Spacing = 12 };
        var message = MacUi.Text(install.Busy ? LinuxStrings.OnboardingView_Installing : install.Message, 13, BellTheme.Ink); message.TextWrapping = TextWrapping.Wrap; message.Name = "setup-install-message"; box.Children.Add(message);
        if (install.Busy) box.Children.Add(new Spinner(BellTheme.Secondary, 16) { HorizontalAlignment = HorizontalAlignment.Left });
        if (install.CanPress) { var press = MacUi.Prominent(install.ButtonLabel, () => _ = InstallAsync()); press.IsEnabled = !Locked; press.Name = "harness-install"; box.Children.Add(press); }
        var card = MacUi.Card(box, new Thickness(18)); card.Margin = new Thickness(0, 22, 0, 0); return card;
    }
    // usage/opencode-setup.md: an API key, or agree to the trial's terms and sign in.
    private Control KeyWay()
    {
        var box = new StackPanel { Spacing = 12 };
        box.Children.Add(Wrapped(LinuxStrings.OnboardingView_OpenCodeKey, 15, BellTheme.Ink, FontWeight.Bold, 0));
        AutomationProperties.SetName(apiKey, LinuxStrings.OnboardingView_OpenCodeKey); box.Children.Add(apiKey);
        var save = MacUi.Prominent(LinuxStrings.EditorForm_SaveLabel_1, () => _ = SaveKeyAsync()); save.IsEnabled = !Locked && saveKey is not null; save.Name = "setup-save-key"; box.Children.Add(save);
        var card = MacUi.Card(box, new Thickness(18)); card.Margin = new Thickness(0, 22, 0, 0); return card;
    }
    private Control TrialWay()
    {
        var box = new StackPanel { Spacing = 12 };
        box.Children.Add(Wrapped(state.StartTerms!, 13, BellTheme.Ink, top: 0));
        var agree = MacUi.Bordered(LinuxStrings.HarnessAuthentication_TermsAgree, () => _ = PerformAsync(async () => Accept(await api.AgreeAndStartSignInAsync(lifetime)))); agree.IsEnabled = !Locked; agree.Name = "setup-agree-start"; box.Children.Add(agree);
        var card = MacUi.Card(box, new Thickness(18)); card.Margin = new Thickness(0, 22, 0, 0); return card;
    }
    private Task SaveKeyAsync()
    {
        var key = (apiKey.Text ?? "").Trim();
        if (key.Length == 0 || saveKey is null) return Task.CompletedTask;
        apiKey.Text = "";
        return PerformAsync(async () => { await saveKey(key); Accept(await api.StatusAsync(lifetime)); });
    }
    private Control Completion()
    {
        var box = new StackPanel { Spacing = 12 };
        box.Children.Add(Wrapped(LinuxStrings.OnboardingView_DoneTitle, 18, BellTheme.Ink, FontWeight.Bold, 0));
        box.Children.Add(Wrapped(LinuxStrings.OnboardingView_DoneBody, 13, BellTheme.Muted, top: 0));
        var start = MacUi.Prominent(LinuxStrings.OnboardingView_Render_4, () => _ = StartAsync()); start.IsEnabled = !Locked; start.HorizontalAlignment = HorizontalAlignment.Stretch; start.Name = "setup-start-guide"; box.Children.Add(start);
        var card = MacUi.Card(box, new Thickness(18)); card.Margin = new Thickness(0, 22, 0, 0); return card;
    }
    private Control Confirmation(string id)
    {
        var box = new StackPanel { Spacing = 12 };
        box.Children.Add(Wrapped(LinuxStrings.OnboardingView_AntigravityTitle, 15, BellTheme.Ink, FontWeight.Bold, 0));
        box.Children.Add(Wrapped(LinuxStrings.OnboardingView_AntigravityBody, 13, BellTheme.Ink, top: 0));
        var row = new WrapPanel();
        var go = MacUi.Prominent(LinuxStrings.StartupViews_ServerSetupView_9, () => { confirming = null; _ = ChooseAsync(id); }); go.Margin = new Thickness(0, 0, 8, 0); go.Name = "setup-confirm-continue"; row.Children.Add(go);
        row.Children.Add(MacUi.Bordered(LocalFormText.Cancel, () => { confirming = null; Render(); })); box.Children.Add(row);
        var card = MacUi.Card(box, new Thickness(18)); card.Margin = new Thickness(0, 22, 0, 0); return card;
    }
    private static string? Cue(string id) => id switch
    {
        "claude" => LinuxStrings.OnboardingView_CueClaude, "codex" => LinuxStrings.OnboardingView_CueCodex, "grok" => LinuxStrings.OnboardingView_CueGrok,
        "cursor" => LinuxStrings.OnboardingView_CueCursor, "opencode" => LinuxStrings.OnboardingView_CueOpenCode, "antigravity" => LinuxStrings.OnboardingView_CueAntigravity, _ => null
    };
    private Button HarnessCard(HarnessOption harness)
    {
        var chosen = selecting == harness.Id;
        var row = new DockPanel();
        Control mark = chosen ? new Spinner(BellTheme.Secondary, 16) : Icons.Draw(ArrowRight, 16); mark.VerticalAlignment = VerticalAlignment.Center; mark.Margin = new Thickness(8, 0, 0, 0);
        DockPanel.SetDock(mark, Dock.Right); row.Children.Add(mark);
        var words = new StackPanel { Spacing = 6 };
        words.Children.Add(MacUi.Text(harness.Name, 13, BellTheme.Ink, FontWeight.Bold));
        if (Cue(harness.Id) is { } cue) words.Children.Add(Wrapped(cue, 11, BellTheme.Muted, top: 0));
        if (chosen) words.Children.Add(Wrapped(HarnessCliInstall.Ready(harness.Install) ? LinuxStrings.OnboardingView_PreparingSignIn : LinuxStrings.OnboardingView_PreparingTool, 12, BellTheme.Violet, top: 0));
        row.Children.Add(words);
        var card = MacUi.Card(row, new Thickness(22));
        if (chosen) { card.BorderBrush = BellTheme.Violet; card.BorderThickness = new Thickness(1.5); }
        var button = MacUi.Bare(card, () => { if (harness.Id == "antigravity") { confirming = harness.Id; Render(); } else _ = ChooseAsync(harness.Id); }, harness.Name);
        button.IsHitTestVisible = !busy; button.Opacity = selecting is null || chosen ? 1 : .45; return button;
    }
    // Mac Menu 「別のAIに変更」: a button that opens the list of AIs.
    private void ChooseMenu(Button button)
    {
        var menu = new MenuFlyout { Placement = PlacementMode.Bottom };
        foreach (var harness in state.Harnesses) { var item = new MenuItem { Header = harness.Name }; item.Click += (_, _) => _ = ChooseAsync(harness.Id); menu.Items.Add(item); }
        button.Flyout = menu;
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
        var screenOnly = LiveTerminalPanel.OnlyScreenChanged(state.Auth, next.Auth);
        state = next;
        if (screenOnly && next.Auth is { } auth) guided.UpdateScreen(auth);
    }
    private Task SendText(string value, bool submit) => PerformAsync(async () => Accept(await api.InputAsync(value, null, lifetime, state.Auth?.SessionId, submit)));
    private Task SendKey(string key) => PerformAsync(async () => Accept(await api.InputAsync(null, key, lifetime, state.Auth?.SessionId)));
    private async Task ChooseAsync(string harness)
    {
        if (busy) return;
        selecting = harness;
        try { await PerformAsync(async () => Accept(await api.SelectAsync(harness, lifetime))); }
        finally { selecting = null; if (!disposed) Render(); }
    }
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
    private Task RespondAsync(AuthenticationUi ui, object response) => PerformAsync(async () =>
    {
        if (needsRefresh || state.Auth?.AuthUi != ui || !ui.CanReply) throw new Notice(LinuxStrings.OnboardingView_RespondAsync_1);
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
