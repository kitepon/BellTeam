using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using BellTeam.Core;

namespace BellTeam.App;

// The guided official sign-in shared by Onboarding, the AIの認証 page and a terminal's AI login (docs/windows-architecture.md): numbered steps first,
// the live terminal folded below. The server owns the state; this only draws the observed stage and hands the input to the caller.
internal sealed class AuthenticationGuide : StackPanel
{
    private readonly Func<AuthenticationUi, string, Task> submit;
    private readonly Func<AuthenticationUi, object, Task> reply;
    private readonly Action<string> failed;
    private readonly Action<string> copy;
    private readonly PasswordBox code = new() { FontSize = 13, Padding = new Thickness(8, 6, 8, 6) };
    private readonly TextBlock codeHint = MacUi.Text(AppStrings.AuthGuide_CodePrompt, 13, MacUi.Muted);
    private readonly AuthenticationTerminalPane pane;
    private readonly Expander disclosure;
    private Button? send;
    private bool locked, drawing, automatic;
    private string? session;
    // The user's own open/close, kept until the session or the automatic value changes.
    private bool? chosen;

    public AuthenticationGuide(Func<string?, string?, bool, Task> live, Func<AuthenticationUi, string, Task> submit, Func<AuthenticationUi, object, Task> reply, Action<string> failed, Action<string>? copy = null)
    {
        this.submit = submit; this.reply = reply; this.failed = failed; this.copy = copy ?? (text => Clipboard.SetText(text));
        pane = new(live, SettingsUi.Ink, SettingsUi.Fill);
        disclosure = TerminalParts.Disclosure(AppStrings.AuthGuide_TerminalDisclosure, pane, false, open => { if (!drawing) chosen = open; });
        disclosure.Margin = new Thickness(0, 16, 0, 0);
        System.Windows.Automation.AutomationProperties.SetAutomationId(disclosure, "auth-terminal-disclosure");
        codeHint.IsHitTestVisible = false; codeHint.Margin = new Thickness(11, 0, 0, 0); codeHint.VerticalAlignment = VerticalAlignment.Center;
        System.Windows.Automation.AutomationProperties.SetName(code, AppStrings.AuthGuide_CodePrompt); System.Windows.Automation.AutomationProperties.SetAutomationId(code, "harness-auth-input");
        code.PasswordChanged += (_, _) => { codeHint.Visibility = code.Password.Length == 0 ? Visibility.Visible : Visibility.Collapsed; UpdateSend(); };
    }

    public string CodeInput => code.Password;
    public void ClearInput() { code.Clear(); pane.ClearInput(); }
    // Only the screen changed: redraw it in place so the focused field stays.
    public void ShowScreen(AuthenticationState auth) => pane.Show(auth);

    // One terminal line: control characters are refused by the server.
    private static string Line(string value) => new string(value.Where(character => !char.IsControl(character)).ToArray()).Trim();
    private void UpdateSend() { if (send is not null) send.IsEnabled = !locked && Line(code.Password).Length != 0; }
    private static Uri? Https(string? address) => Uri.TryCreate(address, UriKind.Absolute, out var uri) && uri.Scheme == "https" ? uri : null;

    // replyable: the caller can answer this prompt now; locked: a request is running or the status needs a refresh; serverText: show the lead and the server's reason.
    public void Show(string harness, AuthenticationState auth, bool locked, bool replyable, bool sending, bool serverText)
    {
        this.locked = locked; send = null;
        if (code.Parent is Panel holder) holder.Children.Remove(code);
        if (codeHint.Parent is Panel hintHolder) hintHolder.Children.Remove(codeHint);
        Children.Clear();
        var ui = auth.AuthUi; var stage = ui?.Stage;
        var broken = auth.Status == "failed" || stage == "failed";
        // OpenCode's Google sign-in ends on a 127.0.0.1 page that does not open: the reply is that address, and the server's sentence says so.
        var pastes = harness == SeatControlApi.OpenCodeId;
        // auth.Message is the server's localized sentence; auth_ui.message is Aiterm's English one.
        var note = pastes ? auth.Message ?? ui?.Message : null;
        if (!string.IsNullOrEmpty(note)) Children.Add(MacUi.Text(note, 13, MacUi.Ink));
        var hint = pastes ? AppStrings.AuthGuide_AddressPrompt : AppStrings.AuthGuide_CodePrompt;
        codeHint.Text = hint; System.Windows.Automation.AutomationProperties.SetName(code, hint);
        var url = ui?.OfficialUrl ?? Https(auth.Url);
        var userCode = ui?.UserCode ?? auth.UserCode;
        if (!broken && stage is "paste_code" or "device_code" or "open_url" or "waiting" or "select" or "complete")
        {
            if (!pastes && serverText && Lead(stage) is { } lead) Children.Add(MacUi.Text(lead, 13, MacUi.Muted));
            switch (stage)
            {
                case "paste_code":
                    Heading(AppStrings.AuthGuide_Step1Open); Children.Add(MacUi.Text(pastes ? AppStrings.AuthGuide_AddressCopy : AppStrings.AuthGuide_Step1Caption, 12, MacUi.Muted, margin: new Thickness(0, 4, 0, 0)));
                    OpenPage(url, true);
                    Heading(pastes ? AppStrings.AuthGuide_AddressPasteTitle : AppStrings.AuthGuide_Step2Paste);
                    if (replyable) Code(ui!, sending, pastes ? AppStrings.AuthGuide_AddressSubmit : AppStrings.HarnessAuthenticationWindow_Render_16);
                    break;
                case "device_code":
                    Heading(AppStrings.AuthGuide_Step1Code); UserCode(userCode);
                    Heading(AppStrings.AuthGuide_Step2Code); OpenPage(url, true); Waiting(AppStrings.AuthGuide_WaitingDevice);
                    break;
                case "select":
                    if (!replyable) break;
                    foreach (var choice in ui!.Choices ?? [])
                    {
                        var option = MacUi.Bordered(choice.Label, () => _ = reply(ui, new { kind = "choice", id = choice.Id })); option.IsEnabled = !locked; option.Margin = new Thickness(0, 12, 0, 0);
                        System.Windows.Automation.AutomationProperties.SetAutomationId(option, "harness-auth-choice-" + choice.Id); Children.Add(option);
                    }
                    break;
                default:
                    // "waiting" may have no page yet (the CLI is starting or checking the answer): no dead buttons then.
                    if (stage != "complete" && url is not null) { Heading(AppStrings.AuthGuide_Step1Open); OpenPage(url, false); UserCode(userCode); }
                    Waiting(AppStrings.AuthGuide_WaitingBrowser);
                    break;
            }
            if (!replyable && ui!.Input is not null && stage is "paste_code" or "select") Warn(AppStrings.HarnessAuthenticationWindow_Render_13);
        }
        else
        {
            // No guided stage: the best-effort page and device code above the terminal.
            if (url is not null) OpenPage(url, false);
            UserCode(userCode);
            var reason = broken || stage == "unavailable" && auth.Terminal is null || ui is null && auth.Terminal is null ? ui?.Message ?? auth.Message : null;
            if (!pastes && serverText && !string.IsNullOrEmpty(reason)) Children.Add(MacUi.Text(reason, 12, MacUi.Ink, margin: new Thickness(0, 12, 0, 0)));
        }
        if (auth.Terminal is null) return;
        pane.Show(auth);
        var open = broken || ui is null || stage == "unavailable";
        if (session != harness + "/" + auth.SessionId || automatic != open) chosen = null;
        session = harness + "/" + auth.SessionId; automatic = open;
        drawing = true; disclosure.IsExpanded = chosen ?? open; drawing = false;
        Children.Add(disclosure);
    }

    private static string? Lead(string stage) => stage switch
    {
        "paste_code" => AppStrings.AuthGuide_LeadPasteCode, "device_code" => AppStrings.AuthGuide_LeadDeviceCode,
        "open_url" or "waiting" => AppStrings.AuthGuide_LeadOpenUrl, "select" => AppStrings.AuthGuide_LeadSelect, _ => null
    };
    private void Heading(string text) => Children.Add(MacUi.Text(text, 14, MacUi.Ink, FontWeights.Bold, new Thickness(0, 16, 0, 0)));
    private void Warn(string text) => Children.Add(MacUi.Text(text, 12, MacUi.Red, margin: new Thickness(0, 12, 0, 0)));
    private void Waiting(string text)
    {
        var line = new DockPanel { Margin = new Thickness(0, 12, 0, 0) };
        var spinner = new Spinner { Width = 14, Height = 14, Stroke = MacUi.Secondary, Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center };
        DockPanel.SetDock(spinner, Dock.Left); line.Children.Add(spinner); line.Children.Add(MacUi.Text(text, 12, MacUi.Muted)); Children.Add(line);
    }
    private void OpenPage(Uri? address, bool required)
    {
        if (address is null) { if (required) Warn(AppStrings.HarnessAuthenticationWindow_Render_12); return; }
        var go = MacUi.Primary(AppStrings.HarnessAuthenticationWindow_Render_17, () => MacUi.OpenUrl(address, failed)); go.Margin = new Thickness(0, 10, 0, 0);
        System.Windows.Automation.AutomationProperties.SetAutomationId(go, "harness-auth-link"); Children.Add(go);
        Children.Add(Copier(AppStrings.AuthGuide_CopyUrl, address.AbsoluteUri, "harness-auth-copy-url"));
    }
    private void UserCode(string? value)
    {
        if (string.IsNullOrEmpty(value)) return;
        var shown = new TextBox { Text = value, IsReadOnly = true, Style = null, BorderThickness = new Thickness(0), Background = Brushes.Transparent, Padding = new Thickness(0), FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 18, Foreground = MacUi.Ink, Margin = new Thickness(0, 10, 0, 0) };
        System.Windows.Automation.AutomationProperties.SetAutomationId(shown, "harness-auth-code"); System.Windows.Automation.AutomationProperties.SetName(shown, AppStrings.HarnessAuthenticationWindow_Render_19); Children.Add(shown);
        Children.Add(Copier(CoreStrings.ChildJoin_CopyCode_1, value, "harness-auth-code-copy"));
    }
    private Button Copier(string label, string value, string id)
    {
        Button? button = null;
        button = MacUi.Bordered(label, () =>
        {
            try { copy(value); }
            catch (Exception error) { failed(AppStrings.StartupViews_Copy_1(UserError.Text(error))); return; }
            MacUi.Relabel(button!, AppStrings.ApprovalsWindow_Answered_7);
        });
        button.Margin = new Thickness(0, 8, 0, 0); System.Windows.Automation.AutomationProperties.SetAutomationId(button, id); return button;
    }
    private void Code(AuthenticationUi ui, bool sending, string sendLabel)
    {
        var row = new DockPanel { Margin = new Thickness(0, 10, 0, 0) };
        var paste = MacUi.Bordered(AppStrings.AuthGuide_Paste, () =>
        {
            try { code.Password = Line(Clipboard.GetText()); }
            catch (Exception error) { failed(UserError.Text(error)); }
        });
        paste.IsEnabled = !locked; paste.Margin = new Thickness(8, 0, 0, 0); System.Windows.Automation.AutomationProperties.SetAutomationId(paste, "harness-auth-paste");
        DockPanel.SetDock(paste, Dock.Right); row.Children.Add(paste);
        var field = new Grid(); code.IsEnabled = !locked; codeHint.Visibility = code.Password.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        field.Children.Add(code); field.Children.Add(codeHint); row.Children.Add(field); Children.Add(row);
        send = MacUi.Primary(sending ? AppStrings.HarnessAuthenticationWindow_Render_15 : sendLabel, () =>
        {
            var value = Line(code.Password); if (value.Length == 0) return;
            code.Clear(); _ = submit(ui, value);
        });
        send.Margin = new Thickness(0, 10, 0, 0); System.Windows.Automation.AutomationProperties.SetAutomationId(send, "harness-auth-submit"); Children.Add(send); UpdateSend();
    }
}
