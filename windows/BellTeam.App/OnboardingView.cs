using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;
using BellTeam.Core;

namespace BellTeam.App;

// Mac OnboardingView + AuthenticationInstructions: choose the first AI, authenticate it on the official site, then start the guide.
internal sealed class OnboardingView : StartupBackdrop, IDisposable
{
    private readonly SetupApi api;
    private readonly Func<SetupState, Task> ready;
    private readonly Action changeServer;
    private readonly CancellationToken lifetime;
    private readonly StackPanel column = new();
    private readonly AuthenticationGuide guide;
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(3) };
    private Window? window;
    private SetupState state;
    // one-send.machine.json: the one operation and the one poll read in flight; stale-read.machine.json: a failed reply waits for a status read.
    private readonly OneSend operation = new(), statusRead = new();
    private readonly StaleRead reply = new();
    private bool busy => operation.Sending;
    private bool needsRefresh => reply.Stale;
    private bool reading => statusRead.Sending;
    private bool disposed;
    // The card just pressed, while the server prepares that AI's tool and login (20-30 s on the first install).
    private string? selecting;
    private readonly Func<bool> confirmAntigravity;
    private string? writeError, readError;
    private int revision;
    public SetupState State => state;
    public string? ErrorText => writeError ?? readError;
    public bool Polling => timer.IsEnabled;
    public bool Busy => busy;
    public string CodeInput => guide.CodeInput;
    public OnboardingView(SetupApi api, SetupState initial, Func<SetupState, Task> ready, Action changeServer, CancellationToken lifetime = default, Func<bool>? confirmAntigravity = null)
    {
        this.confirmAntigravity = confirmAntigravity ?? (() => new ConfirmationWindow(AppStrings.Onboarding_AntigravityTitle, AppStrings.Onboarding_AntigravityBody, AppStrings.StartupViews_ServerSetupView_10) { Owner = Window.GetWindow(this) }.ShowDialog() == true);
        guide = new(SendLiveAsync, SubmitCodeAsync, (ui, response) => RespondAsync(ui, response, true), message => { writeError = message; Render(); });
        this.api = api; state = initial; this.ready = ready; this.changeServer = changeServer; this.lifetime = lifetime;
        Children.Add(Scroll(column, 560, new Thickness(28, 56, 28, 28)));
        Loaded += (_, _) => { window = Window.GetWindow(this); if (window is not null) window.Deactivated += Deactivated; };
        Unloaded += (_, _) => { if (window is not null) window.Deactivated -= Deactivated; window = null; guide.ClearInput(); };
        // Mac: polls only while the app is active; the Windows window is the app.
        timer.Tick += async (_, _) => { if (Window.GetWindow(this) is { IsActive: true }) await PollAsync(); };
        Render(); UpdatePolling();
    }
    private void Deactivated(object? sender, EventArgs args) => guide.ClearInput();
    public void Dispose() { disposed = true; timer.Stop(); guide.ClearInput(); if (window is not null) window.Deactivated -= Deactivated; window = null; }
    private bool Locked => busy || needsRefresh || ErrorText is not null;

    private void Render()
    {
        if (guide.Parent is Border shell) shell.Child = null;
        column.Children.Clear();
        column.Children.Add(MacUi.Text(AppStrings.OnboardingView_Render_1, 34, MacUi.Ink, FontWeights.Bold));
        if (state.Phase == "select_harness")
        {
            column.Children.Add(MacUi.Text(AppStrings.OnboardingView_Render_2, 13, MacUi.Muted, margin: new Thickness(0, 22, 0, 0)));
            foreach (var harness in state.Harnesses) { var card = HarnessCard(harness); card.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(card); }
        }
        else
        {
            var head = new DockPanel { Margin = new Thickness(0, 22, 0, 0) };
            var menu = MacUi.Bordered(AppStrings.Onboarding_SwitchAi, () => { }); menu.IsEnabled = !Locked; ChooseMenu(menu); DockPanel.SetDock(menu, Dock.Right); head.Children.Add(menu);
            var name = state.Harnesses.FirstOrDefault(harness => harness.Id == state.Harness)?.Name;
            head.Children.Add(MacUi.Text(name is null ? AppStrings.OnboardingView_Render_3 : AppStrings.Onboarding_PhaseTitle(name), 17, MacUi.Ink, FontWeights.Bold));
            column.Children.Add(head);
            if (!HarnessCliInstall.Ready(state.Install)) column.Children.Add(Framed(InstallPanel(state.Install!)));
            else if (state.Auth is { Status: "authenticated" }) column.Children.Add(Framed(Done()));
            else if (state.OffersTerms)
            {
                // On blocked the two ways stand in place of the server's sentence (it speaks to apps without this screen); a failure keeps its reason above them.
                if (state.Auth is { Status: "failed" } failed) column.Children.Add(MacUi.Text(failed.Message ?? Description(failed), 13, MacUi.Red, margin: new Thickness(0, 22, 0, 0)));
                column.Children.Add(Framed(TermsWays()));
            }
            else if (state.Auth is { } auth)
            {
                if (!auth.InProgress) column.Children.Add(MacUi.Text(Description(auth), 13, MacUi.Muted, margin: new Thickness(0, 22, 0, 0)));
                guide.Show(state.Harness ?? "", auth, Locked, auth.AuthUi?.CanReply == true || auth.CanType, sendingCode, serverText: true);
                column.Children.Add(Framed(guide));
            }
            var refresh = MacUi.Bordered(AppStrings.OnboardingView_Render_5, () => _ = RefreshAsync()); refresh.IsEnabled = !busy; refresh.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(refresh);
        }
        if (busy && selecting is null) column.Children.Add(new Spinner { Width = 16, Height = 16, Stroke = MacUi.Secondary, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 22, 0, 0) });
        if (ErrorText is { } error) column.Children.Add(MacUi.Text(error, 12, MacUi.Red, margin: new Thickness(0, 22, 0, 0)));
        var server = MacUi.Bordered(AppStrings.OnboardingView_Render_7, changeServer); server.IsEnabled = !busy; server.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(server);
    }
    private static Border Framed(UIElement child) { var card = MacUi.Card(child, new Thickness(22)); card.Margin = new Thickness(0, 22, 0, 0); return card; }
    private UIElement Done()
    {
        var panel = new StackPanel();
        panel.Children.Add(MacUi.Text(AppStrings.Onboarding_DoneTitle, 17, MacUi.Ink, FontWeights.Bold));
        panel.Children.Add(MacUi.Text(AppStrings.Onboarding_DoneBody, 13, MacUi.Muted, margin: new Thickness(0, 8, 0, 0)));
        var start = MacUi.Primary(AppStrings.Onboarding_StartGuide, () => _ = StartAsync()); start.IsEnabled = !Locked; start.Margin = new Thickness(0, 16, 0, 0);
        System.Windows.Automation.AutomationProperties.SetAutomationId(start, "setup-start"); panel.Children.Add(start);
        return panel;
    }
    // OpenCode (usage/opencode-setup.md): an API key, or agree to the shown terms and sign in with the trial. Sign-in never starts by itself.
    private readonly PasswordBox keyInput = new() { FontSize = 13, Padding = new Thickness(8, 6, 8, 6) };
    private UIElement TermsWays()
    {
        if (keyInput.Parent is StackPanel previous) previous.Children.Remove(keyInput);
        var panel = new StackPanel();
        panel.Children.Add(MacUi.Text(AppStrings.Onboarding_OpenCodeKey, 13, MacUi.Ink, FontWeights.Bold));
        keyInput.Margin = new Thickness(0, 8, 0, 0); keyInput.IsEnabled = !Locked;
        System.Windows.Automation.AutomationProperties.SetName(keyInput, AppStrings.Onboarding_OpenCodeKey);
        panel.Children.Add(keyInput);
        var save = MacUi.Primary(AppStrings.Onboarding_OpenCodeUseKey, () => _ = SaveKeyAsync()); save.IsEnabled = !Locked; save.Margin = new Thickness(0, 10, 0, 0);
        System.Windows.Automation.AutomationProperties.SetAutomationId(save, "setup-opencode-key"); panel.Children.Add(save);
        panel.Children.Add(MacUi.Text(state.StartTerms!, 13, SettingsUi.Orange, margin: new Thickness(0, 24, 0, 0)));
        var agree = MacUi.Bordered(AppStrings.Onboarding_OpenCodeAgree, () => _ = PerformAsync(async () => Accept(await api.AgreeAndStartSignInAsync(lifetime)))); agree.IsEnabled = !Locked; agree.Margin = new Thickness(0, 10, 0, 0);
        System.Windows.Automation.AutomationProperties.SetAutomationId(agree, "setup-opencode-agree"); panel.Children.Add(agree);
        return panel;
    }
    private Task SaveKeyAsync()
    {
        var key = keyInput.Password.Trim();
        if (key.Length == 0) return Task.CompletedTask;
        keyInput.Clear();
        return PerformAsync(async () => Accept(await api.SaveOpenCodeKeyAsync(key, lifetime)));
    }
    private static string Description(AuthenticationState auth) => auth.Status switch
    {
        "blocked" => AppStrings.OnboardingView_Description_2, "failed" => AppStrings.OnboardingView_Description_3, _ => AppStrings.OnboardingView_Description_4
    };
    private Button HarnessCard(HarnessOption harness)
    {
        var preparing = selecting == harness.Id;
        var row = new DockPanel(); FrameworkElement arrow = preparing ? new Spinner { Width = 16, Height = 16, Stroke = MacUi.Violet, VerticalAlignment = VerticalAlignment.Center } : MacUi.Glyph("\uE72A", 14); DockPanel.SetDock(arrow, Dock.Right); row.Children.Add(arrow);
        var names = new StackPanel(); names.Children.Add(MacUi.Text(harness.Name, 13, MacUi.Ink, FontWeights.Bold));
        // The server's sentence for an AI that is not installed yet; choosing it leads to the install step.
        if (!HarnessCliInstall.Ready(harness.Install)) names.Children.Add(MacUi.Text(harness.Install!.Message, 12, MacUi.Muted, margin: new Thickness(0, 6, 0, 0)));
        if (Cue(harness.Id) is { } cue) names.Children.Insert(1, MacUi.Text(cue, 12, MacUi.Muted, margin: new Thickness(0, 4, 0, 0)));
        if (preparing) names.Children.Add(MacUi.Text(HarnessCliInstall.Ready(harness.Install) ? AppStrings.Onboarding_PreparingLogin : AppStrings.Onboarding_PreparingInstall, 12, MacUi.Violet, FontWeights.SemiBold, new Thickness(0, 8, 0, 0)));
        row.Children.Add(names);
        var card = MacUi.Card(row, new Thickness(22)); if (preparing) { card.BorderBrush = MacUi.Violet; card.BorderThickness = new Thickness(1.5); }
        var button = MacUi.Bare(card, () => Choose(harness.Id), harness.Name);
        // The pressed card stays at full opacity; the others are dimmed by the disabled look.
        button.IsEnabled = !busy || preparing; button.IsHitTestVisible = !busy; return button;
    }
    private static string? Cue(string id) => id switch
    {
        "claude" => AppStrings.Onboarding_CueClaude, "codex" => AppStrings.Onboarding_CueCodex, "grok" => AppStrings.Onboarding_CueGrok,
        "cursor" => AppStrings.Onboarding_CueCursor, "antigravity" => AppStrings.Onboarding_CueAntigravity, SeatControlApi.OpenCodeId => AppStrings.Onboarding_CueOpenCode, _ => null
    };
    private void Choose(string harness)
    {
        if (busy || harness == "antigravity" && !confirmAntigravity()) return;
        _ = ChooseAsync(harness);
    }
    // Mac Menu 「使うAIを変更」: a button that opens the list of AIs.
    private void ChooseMenu(Button button)
    {
        var menu = new ContextMenu { PlacementTarget = button, Placement = System.Windows.Controls.Primitives.PlacementMode.Bottom };
        foreach (var harness in state.Harnesses) { var item = new MenuItem { Header = harness.Name }; item.Click += (_, _) => Choose(harness.Id); menu.Items.Add(item); }
        button.Click += (_, _) => menu.IsOpen = true;
    }

    // Only the screen differs from what is drawn: redraw the text in place (a full render would take focus from the input field).
    private bool TerminalOnly(SetupState next) => readError is null && writeError is null && next.Phase == state.Phase && next.Harness == state.Harness && next.Install == state.Install
        && state.Auth is { Terminal: not null } before && next.Auth is { Terminal: not null } after && before.SessionId == after.SessionId && before with { Terminal = null } == after with { Terminal = null };
    // One press or line of the mini terminal: no busy render (it would take focus from the field); the answer carries the fresh screen. revision drops a read that began earlier.
    private async Task SendLiveAsync(string? text, string? key, bool submit)
    {
        if (busy || needsRefresh || state.Auth is not { CanType: true, SessionId: { } session }) return;
        revision++;
        try
        {
            var next = await api.InputAsync(text, key, lifetime, session, submit);
            if (state.Auth is { Terminal: { } was } && next.Auth is { Terminal: { } now } && state.Auth.SessionId == next.Auth.SessionId && now.Seq < was.Seq) return;
            var only = TerminalOnly(next);
            Accept(next); writeError = null;
            if (only) guide.ShowScreen(next.Auth!); else Render();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception error) { writeError = WriteFailure(error); reply.Set(true); Render(); }
        finally { revision++; UpdatePolling(); }
    }

    // harness-cli.md: choose -> install -> login. The sentence is the server's, shown as given; the button installs the chosen AI and the server then starts its login.
    private UIElement InstallPanel(HarnessCliInstall install)
    {
        var panel = new StackPanel();
        var message = MacUi.Text(install.Message, 13, install.Warns ? SettingsUi.Orange : MacUi.Muted); System.Windows.Automation.AutomationProperties.SetAutomationId(message, "harness-install-message"); panel.Children.Add(message);
        if (install.Busy) { var spin = InstallLook.Spinner(new Thickness(0, 10, 0, 0)); spin.Visibility = Visibility.Visible; panel.Children.Add(spin); }
        if (install.CanPress)
        {
            var press = MacUi.Prominent(install.ButtonLabel, () => _ = InstallAsync()); press.IsEnabled = !Locked; press.Margin = new Thickness(0, 22, 0, 0);
            System.Windows.Automation.AutomationProperties.SetAutomationId(press, "harness-install"); panel.Children.Add(press);
        }
        return panel;
    }
    private Task InstallAsync() => PerformAsync(async () => Accept(await api.InstallAsync(lifetime)));

    // A message of the app itself (not a server answer): shown as is.
    private sealed class Notice(string message) : Exception(message);
    private static string WriteFailure(Exception error) => error is BellApiException { Status: not null } ? UserError.Text(error) : AppStrings.EditorWindow_RunAsync_1(UserError.Text(error));
    // Mac perform(): one operation at a time; a failure is shown, never resent.
    private async Task PerformAsync(Func<Task> action, bool read = false, bool authReply = false)
    {
        if (busy) return;
        operation.Begin(); writeError = readError = null; revision++; Render();
        try { await action(); if (read) reply.Set(false); }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Notice notice) { writeError = notice.Message; }
        catch (Exception error) { writeError = read ? UserError.Text(error) : WriteFailure(error); if (authReply) reply.Set(true); }
        finally { operation.End(); revision++; }
        Render(); UpdatePolling();
    }
    private void Accept(SetupState next)
    {
        if (next.Auth is { Status: not ("waiting" or "authenticated" or "blocked" or "failed") }) throw new BellApiException(AppStrings.OnboardingView_Accept_1);
        // A screen redraw keeps what is being typed.
        if (next.Auth != state.Auth && !(state.Auth is { } was && next.Auth is { } now && was with { Terminal = null } == now with { Terminal = null })) guide.ClearInput();
        state = next;
    }
    private async Task ChooseAsync(string harness)
    {
        if (busy) return;
        selecting = harness;
        await PerformAsync(async () => { try { Accept(await api.SelectAsync(harness, lifetime)); } finally { selecting = null; } });
    }
    private Task RefreshAsync() => PerformAsync(async () => Accept(await api.StatusAsync(lifetime)), read: true);
    // Mac startGuide: the server must report ready, then the app leaves onboarding.
    private Task StartAsync() => PerformAsync(async () =>
    {
        var next = await api.StartAsync(lifetime); Accept(next);
        if (next.Phase != "ready") throw new Notice(AppStrings.OnboardingView_StartAsync_1);
        await ready(next);
    });
    // The pasted code goes to the live terminal as one line when it takes input, else as the typed reply; one at a time, never resent.
    private readonly OneSend codeSend = new();
    private bool sendingCode => codeSend.Sending;
    private async Task SubmitCodeAsync(AuthenticationUi ui, string value)
    {
        if (busy) return;
        codeSend.Begin();
        try
        {
            await PerformAsync(async () =>
            {
                try
                {
                    if (needsRefresh || state.Auth is not { } auth || auth.AuthUi != ui) throw new Notice(AppStrings.OnboardingView_RespondAsync_1);
                    Accept(auth is { CanType: true, SessionId: { } session } ? await api.InputAsync(value, null, lifetime, session, true) : await api.RespondAsync(ui, new { kind = "authorization_code", value }, lifetime));
                }
                finally { codeSend.End(); }
            }, authReply: true);
        }
        finally { codeSend.End(); }
    }
    // Mac submitAuthResponse: the prompt must still be the one on screen, and a failed reply needs a status refresh before the next one.
    private Task RespondAsync(AuthenticationUi ui, object response, bool valid) => PerformAsync(async () =>
    {
        if (needsRefresh || state.Auth?.AuthUi != ui || !ui.CanReply || !valid) throw new Notice(AppStrings.OnboardingView_RespondAsync_1);
        Accept(await api.RespondAsync(ui, response, lifetime));
    }, authReply: true);

    // The official login is pending, or the server is still checking or installing the chosen AI.
    private bool WantsPolling => state.Auth?.InProgress == true || state.Install is { } install && HarnessInstallRunner.Waiting(install);
    private void UpdatePolling()
    {
        if (!disposed && WantsPolling) { if (!timer.IsEnabled) timer.Start(); }
        else timer.Stop();
    }
    // Every three seconds while the official authentication is pending. A failed read is shown and the next success clears it; the polling itself goes on.
    internal async Task PollAsync()
    {
        if (disposed || busy || needsRefresh || reading || !WantsPolling) return;
        statusRead.Begin(); var seen = revision;
        try
        {
            var next = await api.StatusAsync(lifetime);
            if (seen != revision || busy || needsRefresh) return;
            var changed = readError is not null || next.Phase != state.Phase || next.Harness != state.Harness || next.Auth != state.Auth || next.Install != state.Install || !next.Harnesses.SequenceEqual(state.Harnesses);
            var only = changed && TerminalOnly(next) && next.Harnesses.SequenceEqual(state.Harnesses);
            readError = null; Accept(next); if (only) guide.ShowScreen(next.Auth!); else if (changed) Render();
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { }
        catch (Exception error) { if (seen == revision) { readError = UserError.Text(error); Render(); } }
        finally { statusRead.End(); UpdatePolling(); }
    }
}
