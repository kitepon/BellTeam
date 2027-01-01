using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;
using BellTeam.Core;

namespace BellTeam.App;

public sealed class HarnessAuthenticationWindow : EditorWindow
{
    private readonly HarnessAuthenticationApi api;
    private HarnessAuthenticationOption harness;
    private readonly string? slot, terminalId;
    private readonly string title;
    private readonly Func<string, bool> confirm;
    private readonly Func<string, bool> agree;
    private readonly PasswordBox input = new();
    private readonly AuthenticationGuide guide;
    // removable of the last snapshot (usage u6): null until a server that sends it has answered.
    private bool? canRemove;
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromSeconds(3) };
    private CancellationTokenSource? reading;
    // stale-read.machine.json: the last action did not complete (no polling), and the last poll's read failed.
    private readonly StaleRead lastAction = new(), poll = new();
    // one-send.machine.json: the pasted code on its way.
    private readonly OneSend codeSend = new();
    // harness-login.machine.json: a login this window started and that is still open.
    private readonly StateMachineRunner login = new(StateMachines.Load("harness-login", typeof(HarnessAuthenticationWindow).Assembly));
    private bool loaded, signedOut;
    private bool sending => codeSend.Sending;
    private bool pollingFailed => lastAction.Stale;
    private bool readFailed => poll.Stale;
    private void Own(bool started) => login.Send(started ? "STARTED" : "ENDED");
    private readonly string? accountLabel, limitLine;
    // 「最新版を入れる」(harness-cli.md): the server's install fact of this AI; the login is shown only while it is installed.
    private readonly HarnessInstallRunner installer;
    // The main window when this login is shown as a settings page (AsPage); polling and clearing the code follow that window.
    private Window? host;
    public AuthenticationState? Authentication { get; private set; }
    public bool Started => login.Value.GetValue<string>() == "started";
    // slot: the Claude account slot this window logs in ("2nd"; "1st" or null read the first); null is the single login of every other harness.
    // name/accountLabel/limitLine/signedOut: what the AIの認証 row knew (Mac HarnessAuthenticationScreen): the page title, its e-mail line, its limit line, and a signed-out slot.
    public HarnessAuthenticationWindow(Workspace workspace, HarnessAuthenticationOption harness, Func<string, bool>? confirm = null, string? slot = null, string? name = null, string? accountLabel = null, string? limitLine = null, bool signedOut = false, string? terminalId = null)
        : base(name ?? (slot is null ? harness.Name : harness.Name + " " + AccountText.SlotName(slot)), workspace.ConnectionToken)
    {
        // On a terminal the install fact and the start warning are this BellTeam's own; the terminal answers its own relogin support (reloginSupported).
        this.terminalId = terminalId; if (terminalId is not null) harness = harness with { Install = null, StartWarning = null };
        api = new(workspace.Management.Api); this.harness = harness; this.slot = slot; title = name ?? (slot is null ? harness.Name : harness.Name + " " + AccountText.SlotName(slot));
        this.accountLabel = accountLabel; this.limitLine = limitLine; this.signedOut = signedOut;
        guide = new(SendLiveAsync, SubmitCodeAsync, (ui, response) => PerformAsync(() => api.RespondAsync(this.harness.Id, ui, response, Token, slot: this.slot, terminalId: this.terminalId)), message => Status.Text = message);
        installer = new(api, harness.Id, harness.Install, Token); installer.Changed += InstallChanged;
        this.confirm = confirm ?? (warning => new AuthenticationConfirmationWindow(warning) { Owner = host ?? this }.ShowDialog() == true);
        agree = confirm ?? (terms => new AuthenticationConfirmationWindow(terms, terms: true) { Owner = host ?? this }.ShowDialog() == true);
        SaveButton.Visibility = Visibility.Collapsed; CloseButton.Content = AppStrings.ApprovalsWindow_NotUsable_1; Body.MaxWidth = 650;
        Deactivated += (_, _) => { ClearInput(); StopReading(); }; Closed += (_, _) => { ClearInput(); StopReading(); CancelRemoteSession(); };
        Activated += (_, _) => UpdatePolling(); timer.Tick += async (_, _) => await PollAsync(); Render();
    }
    // An AI that is not installed has no login to read (409 HARNESS_NOT_INSTALLED): the page shows the install sentence and button instead, and follows a running install.
    public Task InitializeAsync()
    {
        if (!HarnessCliInstall.Ready(installer.Install)) { Render(); return installer.FollowAsync(); }
        _ = installer.FollowAsync();
        return PerformAsync(() => api.StatusAsync(harness.Id, Token, slot: slot, terminalId: terminalId), clearInput: false);
    }
    private bool wasAbsent;
    private void InstallChanged()
    {
        Render();
        // It was absent and now runs: read its login once, after the press and its reads have ended.
        if (wasAbsent && HarnessCliInstall.Ready(installer.Install) && !installer.Running) { wasAbsent = false; _ = InitializeAsync(); }
    }
    public override FrameworkElement AsPage(Action close, bool keepActions = false)
    {
        var page = base.AsPage(close, keepActions);
        EventHandler activated = (_, _) => UpdatePolling(), deactivated = (_, _) => { ClearInput(); StopReading(); };
        page.Loaded += (_, _) => { if (host is null && Window.GetWindow(page) is { } window) { host = window; host.Activated += activated; host.Deactivated += deactivated; UpdatePolling(); } };
        page.Unloaded += (_, _) => { ClearInput(); StopReading(); CancelRemoteSession(); if (host is not null) { host.Activated -= activated; host.Deactivated -= deactivated; host = null; } };
        return page;
    }
    private AuthenticationProgress Progress => AuthenticationProgress.From(Authentication, loaded, signedOut, sending);
    private bool SessionOpen => Started || Authentication?.AuthUi is { Binding: not null, Stage: not "complete" };
    private bool CanStart => (harness.ReloginSupported != false || Authentication is { Status: not "authenticated" }) && Authentication?.AuthUi is not { Binding: not null, Stage: not "complete" };
    // Mac HarnessAuthenticationScreen (settings-user-flow S7, 4.9b): the account, its badge and one sentence always; below, only what the stage needs.
    // The server's own title and message (Aiterm's words) are not shown: the stage sentence says it.
    private void Render()
    {
        if (input.Parent is Panel parent) parent.Children.Remove(input);
        if (guide.Parent is Panel guideParent) guideParent.Children.Remove(guide);
        Body.Children.Clear();
        var progress = Progress;
        var head = new Grid { Margin = new Thickness(0, 0, 0, 12) };
        head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto }); head.ColumnDefinitions.Add(new ColumnDefinition()); head.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        head.Children.Add(SettingsUi.Tile(SettingsPage.Ai, 40));
        var names = new StackPanel { Margin = new Thickness(12, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center }; names.Children.Add(SettingsUi.Text(title, 17, SettingsUi.Ink, FontWeights.SemiBold));
        if (!string.IsNullOrEmpty(accountLabel)) names.Children.Add(SettingsUi.Text(accountLabel, 13, SettingsUi.Secondary, null, new Thickness(0, 2, 0, 0)));
        Grid.SetColumn(names, 1); head.Children.Add(names);
        var cli = installer.Install; var absent = !HarnessCliInstall.Ready(cli); wasAbsent |= absent;
        var absentRow = absent ? HarnessRowState.FromInstall(cli!) : null;
        var badge = absentRow is not null ? SettingsUi.Badge(absentRow.Title, absentRow.Tone == HarnessTone.Muted ? SettingsTone.Gray : SettingsTone.Orange) : SettingsUi.Badge(progress.Badge, progress.Tone); Grid.SetColumn(badge, 2); head.Children.Add(badge); Body.Children.Add(head);
        var card = new StackPanel();
        if (absent) { AddInstall(quiet: false); Place(); return; }
        if (limitLine is not null) card.Children.Add(SettingsUi.Text("\u26A0 " + limitLine, 13, SettingsUi.Orange, null, new Thickness(0, 0, 0, 10)));
        var detail = SettingsUi.Text(progress.Detail, 14, progress.Tone == SettingsTone.Green ? SettingsUi.Ink : SettingsUi.ToneBrush(progress.Tone)); System.Windows.Automation.AutomationProperties.SetAutomationId(detail, "harness-auth-status");
        // OpenCode's wait line would ask for a code; the server's sentence in the guide says what to paste.
        if (!(harness.Id == SeatControlApi.OpenCodeId && progress.Stage == AuthenticationStage.WaitingCode)) card.Children.Add(detail);
        if (progress.Stage == AuthenticationStage.Done)
            card.Children.Add(SettingsUi.Text(AppStrings.HarnessAuthenticationWindow_Render_2((slot is null && terminalId is null && harness.Id != "claude" ? AppStrings.HarnessAuthenticationWindow_Render_1(harness.UsageText) : "")), 13, SettingsUi.Muted, null, new Thickness(0, 10, 0, 0)));
        var blocked = pollingFailed || Status.Text.Length != 0;
        switch (progress.Stage)
        {
            // A first read that failed (a terminal that cannot be reached) stays here: the press to read again.
            case AuthenticationStage.Checking: card.Children.Add(SettingsUi.Text(AppStrings.HarnessAuthenticationWindow_Render_3, 13, SettingsUi.Secondary, null, new Thickness(0, 10, 0, 0))); if (blocked) card.Children.Add(Refresh()); break;
            case AuthenticationStage.Unknown: card.Children.Add(Refresh()); break;
            case AuthenticationStage.NeedsLogin: AddStart(AppStrings.HarnessAuthenticationWindow_Render_4, quiet: false); if (blocked) card.Children.Add(Refresh()); break;
            case AuthenticationStage.Failed:
                // A failed login keeps the CLI's last screen: the user sees its real error.
                Instructions(); AddStart(AppStrings.HarnessAuthenticationWindow_Render_5, quiet: false); card.Children.Add(Refresh()); break;
            case AuthenticationStage.WaitingSite or AuthenticationStage.WaitingCode or AuthenticationStage.SendingCode:
                Instructions(); if (blocked) card.Children.Add(Refresh()); AddCancel(); break;
            // An older server without the typed stage reads as confirming; its raw input stays reachable while this window started the login.
            case AuthenticationStage.Confirming: Instructions(); if (blocked) card.Children.Add(Refresh()); AddCancel(); break;
            default:
                if (CanStart) AddStart(AppStrings.HarnessAuthenticationWindow_Render_5, quiet: true);
                else card.Children.Add(SettingsUi.Text(string.IsNullOrEmpty(harness.StartWarning) ? AppStrings.HarnessAuthenticationWindow_Render_7 : harness.StartWarning, 13, SettingsUi.Muted, null, new Thickness(0, 10, 0, 0)));
                if (blocked) card.Children.Add(Refresh());
                AddRemove();
                break;
        }
        AddInstall(quiet: true); Place();

        void Place() { var holder = SettingsUi.Card(card); holder.CornerRadius = new CornerRadius(14); holder.Padding = new Thickness(18); Body.Children.Add(holder); }
        // The server's sentence as given, and the one button (the same press installs and updates). Not installed: it is the whole page.
        void AddInstall(bool quiet)
        {
            if (cli is null) return;
            var text = SettingsUi.Text(installer.Error is { } error ? cli.Message + "\n" + error : cli.Message, quiet ? 13 : 14, InstallLook.Sentence(cli), null, new Thickness(0, quiet ? 14 : 0, 0, 0));
            System.Windows.Automation.AutomationProperties.SetAutomationId(text, "harness-install-message"); card.Children.Add(text);
            if (cli.Busy) { var spin = InstallLook.Spinner(new Thickness(0, 6, 0, 0)); spin.Visibility = Visibility.Visible; card.Children.Add(spin); }
            if (!cli.CanPress) return;
            var press = quiet ? SettingsUi.Capsule(installer.PressLabel, Brushes.Transparent, SettingsUi.Violet, 8, 13, new Thickness(0, 4, 0, 4)) : SettingsUi.MainButton(installer.PressLabel);
            if (quiet) { press.HorizontalAlignment = HorizontalAlignment.Left; press.Margin = new Thickness(0, 6, 0, 0); press.FontWeight = FontWeights.Normal; } else press.Margin = new Thickness(0, 12, 0, 0);
            press.IsEnabled = !installer.Running; System.Windows.Automation.AutomationProperties.SetAutomationId(press, "harness-install"); press.Click += async (_, _) => await installer.PressAsync(); card.Children.Add(press);
        }

        void AddStart(string label, bool quiet)
        {
            if (!CanStart) return;
            var start = quiet ? SettingsUi.Capsule(label, Brushes.Transparent, SettingsUi.Violet, 8, 13, new Thickness(0, 4, 0, 4)) : SettingsUi.MainButton(label);
            if (quiet) { start.HorizontalAlignment = HorizontalAlignment.Left; start.Margin = new Thickness(0, 10, 0, 0); start.FontWeight = FontWeights.Normal; }
            start.IsEnabled = !Busy && !blocked; System.Windows.Automation.AutomationProperties.SetAutomationId(start, "harness-auth-start");
            start.Click += async (_, _) => await StartAsync(); card.Children.Add(start);
        }
        // usage u6: the server says whether this login can be signed out (Claude's slots keep their own row in the AI list); never a button that can only fail.
        void AddRemove()
        {
            if (canRemove != true || progress.Stage != AuthenticationStage.Done || harness.Id == "claude" && terminalId is null) return;
            var remove = SettingsUi.Capsule(AppStrings.ClaudeLogin_Remove, SettingsUi.Fill, SettingsUi.Ink, 8, 13, new Thickness(12, 6, 12, 6)); remove.HorizontalAlignment = HorizontalAlignment.Left; remove.Margin = new Thickness(0, 10, 0, 0); remove.FontWeight = FontWeights.Normal; remove.IsEnabled = !Busy;
            System.Windows.Automation.AutomationProperties.SetAutomationId(remove, "harness-auth-remove"); remove.Click += async (_, _) => await RemoveAsync(); card.Children.Add(remove);
        }
        Button Refresh()
        {
            var refresh = SettingsUi.Capsule(AppStrings.GoalViews_Render_10, SettingsUi.Fill, SettingsUi.Ink, 8, 13, new Thickness(12, 6, 12, 6)); refresh.HorizontalAlignment = HorizontalAlignment.Left; refresh.Margin = new Thickness(0, 10, 0, 0); refresh.FontWeight = FontWeights.Normal;
            System.Windows.Automation.AutomationProperties.SetAutomationId(refresh, "harness-auth-refresh"); refresh.Click += async (_, _) => { Status.Text = ""; await InitializeAsync(); }; return refresh;
        }
        void AddCancel()
        {
            if (!SessionOpen) return;
            var cancel = SettingsUi.Capsule(AppStrings.ApprovalsWindow_DeviceStrip_1, SettingsUi.Fill, SettingsUi.Ink, 8, 13, new Thickness(12, 6, 12, 6)); cancel.HorizontalAlignment = HorizontalAlignment.Left; cancel.Margin = new Thickness(0, 10, 0, 0); cancel.FontWeight = FontWeights.Normal; cancel.IsEnabled = !Busy;
            System.Windows.Automation.AutomationProperties.SetAutomationId(cancel, "harness-auth-cancel");
            cancel.Click += async (_, _) => await PerformAsync(async () => { await api.CancelAsync(harness.Id, Token, slot: slot, terminalId: terminalId); Own(false); return await api.StatusAsync(harness.Id, Token, slot: slot, terminalId: terminalId); });
            card.Children.Add(cancel);
        }
        // Mac AuthenticationInstructions with showsServerText: false — only the stage Aiterm observed decides the controls.
        void Instructions()
        {
            if (Authentication is not { } auth) return;
            if (auth.AuthUi is not null || auth.Terminal is not null)
            {
                guide.Show(harness.Id, auth, Busy || sending, !pollingFailed && (auth.AuthUi?.CanRespond == true || auth.CanType), sending, serverText: false);
                card.Children.Add(guide); return;
            }
            // An older server without the typed stage: the raw input and keys, while this window started the login.
            if (auth.InputRequired && Started)
            {
                System.Windows.Automation.AutomationProperties.SetName(input, AppStrings.HarnessAuthenticationWindow_Render_10); input.Margin = new Thickness(0, 10, 0, 0); card.Children.Add(input);
                var send = new Button { Content = AppStrings.HarnessAuthenticationWindow_Render_11, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 10, 0, 6) }; card.Children.Add(send);
                send.Click += (_, _) => { if (input.Password.Length == 0) return; var text = input.Password; input.Clear(); _ = PerformAsync(() => api.InputAsync(harness.Id, text, null, Token, slot: slot, terminalId: terminalId)); };
                var keys = new WrapPanel(); card.Children.Add(keys);
                foreach (var key in new[] { "Enter", "Up", "Down", "Tab" }) { var button = new Button { Content = key }; button.Click += (_, _) => _ = PerformAsync(() => api.InputAsync(harness.Id, null, key, Token, slot: slot, terminalId: terminalId)); keys.Children.Add(button); }
            }
            else input.Clear();
            if (Uri.TryCreate(auth.Url, UriKind.Absolute, out var legacy) && legacy.Scheme == "https") card.Children.Add(OpenSite(legacy));
            if (!string.IsNullOrEmpty(auth.UserCode)) AddUserCode(auth.UserCode);
        }
        Button OpenSite(Uri address)
        {
            var link = SettingsUi.Capsule(AppStrings.HarnessAuthenticationWindow_Render_17, Brushes.Transparent, SettingsUi.Violet, 8, 13, new Thickness(0, 4, 0, 4)); link.HorizontalAlignment = HorizontalAlignment.Left; link.Margin = new Thickness(0, 10, 0, 0);
            System.Windows.Automation.AutomationProperties.SetAutomationId(link, "harness-auth-link");
            link.Click += (_, _) => { try { Process.Start(new ProcessStartInfo(address.AbsoluteUri) { UseShellExecute = true }); } catch (Exception error) { Status.Text = AppStrings.HarnessAuthenticationWindow_Render_18(UserError.Text(error)); } };
            return link;
        }
        void AddUserCode(string code)
        {
            card.Children.Add(SettingsUi.Text(AppStrings.HarnessAuthenticationWindow_Render_19, 12, SettingsUi.Secondary, null, new Thickness(0, 10, 0, 2)));
            var value = new TextBox { Text = code, IsReadOnly = true, BorderThickness = new Thickness(0), Background = Brushes.Transparent, FontFamily = new FontFamily("Consolas"), FontSize = 18 };
            System.Windows.Automation.AutomationProperties.SetAutomationId(value, "harness-auth-code"); card.Children.Add(value);
        }
    }
    // Leaving the screen ends a login this app started on the terminal, so no session is left waiting there. Best effort: nothing is left on screen to show a failure on.
    private bool exitCancelled;
    private void CancelRemoteSession()
    {
        if (terminalId is null || exitCancelled || !SessionOpen) return;
        exitCancelled = true; Own(false);
        _ = api.CancelAsync(harness.Id, CancellationToken.None, terminalId: terminalId).ContinueWith(task => _ = task.Exception, TaskScheduler.Default);
    }
    // The terminal's own refusals (409 relogin unsupported / target changed, 503 unavailable) carry the server's localized sentence: shown as given. A changed target forgot the session there.
    private string? Refusal(Exception error)
    {
        if (terminalId is null || error is not BellApiException { Code: "HARNESS_AUTH_RELOGIN_UNSUPPORTED" or "HARNESS_AUTH_REMOTE_TARGET_CHANGED" or "HARNESS_AUTH_TERMINAL_UNAVAILABLE" } refusal) return null;
        if (refusal.Code == "HARNESS_AUTH_REMOTE_TARGET_CHANGED") Own(false);
        return refusal.Message;
    }
    private async Task RemoveAsync()
    {
        if (Busy || canRemove != true) return;
        if (new ConfirmationWindow(AppStrings.ClaudeLogin_Remove, title, AppStrings.ClaudeLogin_Remove) { Owner = host ?? this }.ShowDialog() != true) return;
        await PerformAsync(async () => { await api.RemoveAsync(harness.Id, Token, slot: slot, terminalId: terminalId); Own(false); return await api.StatusAsync(harness.Id, Token, slot: slot, terminalId: terminalId); });
    }
    private void ClearInput() { input.Clear(); guide.ClearInput(); }
    // The pasted code goes to the live terminal as one line when it takes input, else as the typed reply. A failure holds the screen until the status is read again.
    private async Task SubmitCodeAsync(AuthenticationUi ui, string value)
    {
        if (Busy || sending || Authentication is not { } auth || auth.AuthUi != ui) return;
        codeSend.Begin(); Render();
        try
        {
            await PerformAsync(() => auth is { CanType: true, SessionId: { } session }
                ? api.InputAsync(harness.Id, value, null, Token, slot: slot, terminalId: terminalId, sessionId: session, submit: true)
                : api.RespondAsync(harness.Id, ui, new { kind = "authorization_code", value }, Token, slot: slot, terminalId: terminalId));
        }
        finally { codeSend.End(); if (!Token.IsCancellationRequested) Render(); }
    }
    // One press or line of the mini terminal. No busy render and no focus loss: the answer carries the fresh screen and Apply redraws it in place.
    private async Task SendLiveAsync(string? text, string? key, bool submit)
    {
        if (Busy || Authentication is not { CanType: true, SessionId: { } session }) return;
        try { var next = await api.InputAsync(harness.Id, text, key, Token, slot: slot, terminalId: terminalId, sessionId: session, submit: submit); Token.ThrowIfCancellationRequested(); Apply(next); }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { }
        catch (Exception error) { Status.Text = Refusal(error) ?? UserError.Text(error); }
    }
    public async Task StartAsync()
    {
        if (Busy || harness.ReloginSupported == false && Authentication is not { Status: not "authenticated" }) return;
        ClearInput();
        if (harness.NeedsStartConfirmation(Authentication) && !confirm(harness.StartWarning!)) return;
        var terms = harness.StartTerms;
        if (!string.IsNullOrEmpty(terms) && !agree(terms)) return;
        await PerformAsync(async () => { var next = await api.StartAsync(harness.Id, Token, slot: slot, terminalId: terminalId, termsShown: !string.IsNullOrEmpty(terms)); Own(next.Auth?.Status != "authenticated"); return next; });
    }
    private async Task PerformAsync(Func<Task<HarnessAuthenticationResponse>> action, bool clearInput = true)
    {
        if (Busy) return;
        StopReading(); if (clearInput) ClearInput(); var completed = false;
        await RunAsync(async () =>
        {
            try { var next = await action(); Token.ThrowIfCancellationRequested(); Apply(next); completed = true; }
            catch (Exception error) when (Refusal(error) is { } text) { Status.Text = text; }
            return false;
        });
        lastAction.Set(!completed); if (!Token.IsCancellationRequested) Render(); UpdatePolling();
    }
    private void Apply(HarnessAuthenticationResponse next)
    {
        if (next.Harness != harness.Id) throw new BellApiException(AppStrings.HarnessAuthenticationWindow_Apply_1);
        if (next.Slot is { } answered && answered != (slot ?? "1st")) throw new BellApiException(AppStrings.HarnessAuthenticationWindow_Apply_2);
        // An older server ignores ?terminalId= and would answer this BellTeam's own login: only the terminal's own snapshot is shown for it.
        if (next.TerminalId != terminalId) throw new BellApiException(AppStrings.HarnessAuthenticationWindow_Apply_3);
        if (terminalId is not null && next.ReloginSupported is { } relogin) harness = harness with { ReloginSupported = relogin };
        if (next.Removable is { } removable) { canRemove = removable; if (terminalId is null) harness = harness with { StartWarning = next.StartWarning }; }
        // A terminal's login page is opened without the list row, so the terms come with its snapshot.
        if (next.StartTerms is { } startTerms) harness = harness with { StartTerms = startTerms };
        if (Authentication is { Terminal: { } was } && next.Auth is { Terminal: { } now } && Authentication.SessionId == next.Auth.SessionId)
        {
            // A read that began before the last input must not bring the older screen back.
            if (now.Seq < was.Seq) return;
            if (Authentication with { Terminal = null } == next.Auth with { Terminal = null }) { Authentication = next.Auth; guide.ShowScreen(Authentication); return; }
        }
        var changed = Authentication != next.Auth; Authentication = next.Auth; loaded = true;
        timer.Interval = TimeSpan.FromSeconds(Authentication?.Terminal is null ? 3 : 1);
        // A login finished here replaces the signed-out credentials the row reported.
        if (Authentication?.Status == "authenticated") { if (Started) signedOut = false; Own(false); }
        if (Authentication?.InProgress != true) timer.Stop();
        if (changed) ClearInput(); Render();
    }
    private void StopReading() { timer.Stop(); reading?.Cancel(); }
    private void UpdatePolling() { if (!Token.IsCancellationRequested && !pollingFailed && (host?.IsActive ?? IsActive) && Authentication?.InProgress == true) timer.Start(); }
    private async Task PollAsync()
    {
        if (Busy || reading is not null) return;
        using var current = CancellationTokenSource.CreateLinkedTokenSource(Token); reading = current;
        try
        {
            var next = await api.StatusAsync(harness.Id, current.Token, slot: slot, terminalId: terminalId); current.Token.ThrowIfCancellationRequested();
            if (readFailed) { poll.Set(false); Status.Text = ""; }
            if (!Busy && Authentication != next.Auth) Apply(next);
        }
        catch (OperationCanceledException) when (current.IsCancellationRequested) { }
        // Trony 11-08: a transient read failure is shown and the next tick reads again; the next success clears it.
        catch (Exception error) { poll.Set(true); Status.Text = Refusal(error) ?? UserError.Text(error); }
        finally { reading = null; }
    }
}
public sealed class AuthenticationConfirmationWindow : EditorWindow
{
    public AuthenticationConfirmationWindow(string warning, bool terms = false) : base(terms ? AppStrings.HarnessAuthentication_TermsTitle : AppStrings.HarnessAuthenticationWindow_AuthenticationConfirmationWindow_1)
    {
        Width = 700; Height = 330; MinHeight = 280;
        Heading(Title); Body.Children.Add(SecretCard.CardBody(warning));
        CloseButton.Content = AppStrings.HarnessAuthenticationWindow_AuthenticationConfirmationWindow_3; CloseButton.IsCancel = true;
        SaveButton.Content = terms ? AppStrings.HarnessAuthentication_TermsAgree : AppStrings.HarnessAuthenticationWindow_AuthenticationConfirmationWindow_4; SaveButton.Click += (_, _) => DialogResult = true;
    }
}
