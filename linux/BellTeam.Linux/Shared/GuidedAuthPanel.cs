using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Input.Platform;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

// Guided AI sign-in (server-setup-guide-ux §3.5), shared by first-run setup, 設定 > AIの認証 and a terminal's login: the numbered steps first, the live terminal folded below them.
internal sealed class GuidedAuthPanel : StackPanel
{
    private readonly Action<Uri> open;
    private readonly Action<AuthenticationUi, object> respond;
    private readonly Func<string, bool, Task> sendText;
    private readonly Action<string> fail;
    private readonly TextBox code = new() { PasswordChar = '•', FontSize = 13, Name = "harness-auth-input" };
    private readonly LiveTerminalPanel live;
    private readonly Expander disclosure;
    private AuthenticationState? auth;
    private string? session;
    private bool enabled, automatic, sending;
    private Button? submit;
    // The sign-in whose reply is the whole address of the page that does not open, not a code (OpenCode).
    public bool PastesAddress { get; init; }

    public GuidedAuthPanel(Action<Uri> open, Action<AuthenticationUi, object> respond, Func<string, bool, Task> sendText, Func<string, Task> sendKey, Action<string> fail)
    {
        this.open = open; this.respond = respond; this.sendText = sendText; this.fail = fail;
        live = new(sendText, sendKey);
        disclosure = new Expander { Header = new TextBlock { Text = LinuxStrings.GuidedAuth_TerminalDisclosure, FontSize = 13, TextWrapping = TextWrapping.Wrap }, Content = live, HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch, Name = "auth-terminal-disclosure" };
        code.TextWrapping = TextWrapping.Wrap;   // the prompt for a whole address is longer than a phone's box
        code.TextChanged += (_, _) => UpdateSubmit();
    }

    public static bool Guided(AuthenticationState auth) => auth.AuthUi?.Stage is "paste_code" or "open_url" or "device_code" or "select" or "waiting" or "complete";

    // The pasted code and the terminal field leave the screen as soon as the window is left.
    public void Clear() { code.Clear(); live.Clear(); }
    // A poll that changed only the terminal screen redraws in place.
    public void UpdateScreen(AuthenticationState next) { auth = next; if (next.Terminal is { } terminal) live.Update(terminal, next.CanType); }

    // canReply false: the answers of this prompt cannot be trusted any more (a failed read), so none is offered.
    public void Update(AuthenticationState next, bool enabled, bool canReply)
    {
        if (auth is { } before && (before.AuthUi != next.AuthUi || before.SessionId != next.SessionId)) code.Clear();
        auth = next; this.enabled = enabled; if (enabled) sending = false; submit = null;
        (code.Parent as Panel)?.Children.Remove(code);
        code.PlaceholderText = PastesAddress ? LinuxStrings.GuidedAuth_AddressPrompt : LinuxStrings.GuidedAuth_CodePrompt;
        AutomationProperties.SetName(code, code.PlaceholderText);
        Children.Clear(); Spacing = 14;
        var ui = next.AuthUi;
        if (Guided(next)) Card(next, ui!, canReply);
        else
        {
            // No usable steps: the official page and code stay reachable above the terminal, which is then the login itself.
            if (Uri.TryCreate(ui?.Url ?? next.Url, UriKind.Absolute, out var page) && page.Scheme == "https" && page.UserInfo.Length == 0) Children.Add(Links(page));
            if (!string.IsNullOrEmpty(ui?.UserCode ?? next.UserCode)) Children.Add(Code((ui?.UserCode ?? next.UserCode)!));
            if (next.Terminal is null && !string.IsNullOrEmpty(ui?.Message ?? next.Message)) Children.Add(Words((ui?.Message ?? next.Message)!, 13, BellTheme.Ink));
        }
        if (next.Terminal is { } screen)
        {
            var needed = !Guided(next) || next.Status == "failed";
            if (next.SessionId != session) disclosure.IsExpanded = needed;
            else if (needed && !automatic) disclosure.IsExpanded = true;
            session = next.SessionId; automatic = needed;
            live.Update(screen, next.CanType); Children.Add(disclosure);
        }
    }

    private void Card(AuthenticationState state, AuthenticationUi ui, bool canReply)
    {
        var official = ui.OfficialUrl ?? (Uri.TryCreate(state.Url, UriKind.Absolute, out var url) && url.Scheme == "https" && url.UserInfo.Length == 0 ? url : null);
        var userCode = ui.UserCode ?? state.UserCode;
        if (ui.Stage is "select" or "complete" || state.Status == "failed")
        {
            if (!string.IsNullOrEmpty(ui.Title)) Children.Add(Words(ui.Title, 14, BellTheme.Ink, FontWeight.Bold));
            if (!string.IsNullOrEmpty(ui.Message)) Children.Add(Words(ui.Message, 13, BellTheme.Muted));
        }
        if (ui.Stage == "device_code" && !string.IsNullOrEmpty(userCode)) Children.Add(Step(LinuxStrings.GuidedAuth_CopyCodeTitle, Code(userCode)));
        // A "waiting" step of a login nobody started has neither a link nor anything to wait for.
        if (ui.Stage is "open_url" or "paste_code" or "device_code" || ui.Stage == "waiting" && (official is not null || state.Status == "waiting"))
        {
            var step = new StackPanel { Spacing = 10 };
            if (official is not null) step.Children.Add(Links(official));
            else if (ui.Stage != "waiting") step.Children.Add(Words(LinuxStrings.OnboardingView_Instructions_2, 12, BellTheme.Red));
            if (ui.Stage == "paste_code") step.Children.Add(Words(PastesAddress ? LinuxStrings.GuidedAuth_AddressCopy : LinuxStrings.GuidedAuth_CopyAfterSignIn, 12, BellTheme.Muted));
            if (ui.Stage is "open_url" or "waiting" && state.Status == "waiting") step.Children.Add(Waiting(LinuxStrings.GuidedAuth_WaitingBrowser));
            if (ui.Stage == "device_code") step.Children.Add(Waiting(LinuxStrings.GuidedAuth_WaitingCode));
            Children.Add(Step(ui.Stage == "device_code" ? LinuxStrings.GuidedAuth_EnterCodeTitle : LinuxStrings.GuidedAuth_OpenTitle, step));
        }
        if (ui.Stage == "paste_code")
        {
            // A live terminal takes the code itself; otherwise the reply goes to the observed prompt.
            var accepts = canReply && (state.CanType || ui.CanReply);
            if (!accepts) { if (ui.Input is not null) Children.Add(Words(LinuxStrings.OnboardingView_Instructions_6, 12, BellTheme.Red)); return; }
            var step = new StackPanel { Spacing = 10 };
            var row = new DockPanel();
            var paste = MacUi.Bordered(LinuxStrings.GuidedAuth_Paste, () => _ = PasteAsync()); paste.Name = "harness-auth-paste"; paste.IsEnabled = enabled; paste.Margin = new Thickness(8, 0, 0, 0); paste.VerticalAlignment = VerticalAlignment.Center;
            DockPanel.SetDock(paste, Dock.Right); row.Children.Add(paste); code.IsEnabled = enabled; row.Children.Add(code); step.Children.Add(row);
            submit = MacUi.Prominent(sending ? LinuxStrings.GuidedAuth_Verifying : PastesAddress ? LinuxStrings.GuidedAuth_AddressSubmit : LinuxStrings.GuidedAuth_Submit, () =>
            {
                var value = (code.Text ?? "").Trim(); if (value.Length == 0 || auth is not { AuthUi: { } prompt } now) return;
                code.Clear(); sending = true;
                if (now.CanType) _ = sendText(value, true); else respond(prompt, new { kind = "authorization_code", value });
            });
            submit.Name = "harness-auth-submit"; submit.HorizontalAlignment = HorizontalAlignment.Stretch; step.Children.Add(submit); UpdateSubmit();
            Children.Add(Step(PastesAddress ? LinuxStrings.GuidedAuth_AddressPasteTitle : LinuxStrings.GuidedAuth_PasteTitle, step));
        }
        if (ui.Stage == "select" && canReply && ui.CanReply)
            foreach (var choice in ui.Choices ?? [])
            {
                var option = MacUi.Bordered(choice.Label, () => respond(ui, new { kind = "choice", id = choice.Id })); option.IsEnabled = enabled; option.Name = "harness-auth-choice-" + choice.Id; Children.Add(option);
            }
    }

    private void UpdateSubmit() { if (submit is not null) submit.IsEnabled = enabled && (code.Text ?? "").Trim().Length != 0; }

    private Control Links(Uri page)
    {
        var row = new WrapPanel();
        var go = MacUi.Prominent(LinuxStrings.OnboardingView_Instructions_1, () => open(page)); go.Name = "harness-auth-link"; go.Margin = new Thickness(0, 0, 8, 4); row.Children.Add(go);
        var copy = CopyButton(LinuxStrings.GuidedAuth_CopyUrl, page.AbsoluteUri); copy.Name = "harness-auth-copy-url"; copy.Margin = new Thickness(0, 0, 0, 4); row.Children.Add(copy);
        return row;
    }

    private Control Code(string value)
    {
        var box = new StackPanel { Spacing = 8 };
        var shown = new TextBox { Classes = { "bare" }, Text = value, IsReadOnly = true, FontFamily = BellTheme.Mono, FontSize = 20, Name = "harness-auth-code" };
        AutomationProperties.SetName(shown, LinuxStrings.HarnessAuthenticationWindow_Render_11); box.Children.Add(shown);
        var copy = CopyButton(LinuxStrings.GuidedAuth_CopyCode, value); copy.Name = "harness-auth-copy-code"; box.Children.Add(copy);
        return box;
    }

    private Button CopyButton(string label, string value)
    {
        var words = new TextBlock { Text = label, FontSize = 13, Foreground = BellTheme.Ink };
        var button = MacUi.Bordered(label, () => _ = Run()); button.Content = words;
        async Task Run()
        {
            try { await Clipboard().SetTextAsync(value); words.Text = LinuxStrings.ApprovalsDetail_Answered_6; }
            catch (Exception error) { fail(LinuxStrings.StartupViews_Copy_1(error.Message)); }
        }
        return button;
    }

    private IClipboard Clipboard() => TopLevel.GetTopLevel(this)?.Clipboard ?? throw new InvalidOperationException(LinuxStrings.ImageViewer_CopyAsync_1);

    private async Task PasteAsync()
    {
        try { if (await Clipboard().TryGetTextAsync() is { } text) code.Text = text.Trim(); }
        catch (Exception error) { fail(error.Message); }
    }

    private static Control Step(string title, Control body)
    {
        var column = new StackPanel { Spacing = 10 };
        column.Children.Add(Words(title, 15, BellTheme.Ink, FontWeight.Bold)); column.Children.Add(body);
        return MacUi.Card(column, new Thickness(18));
    }

    private static Control Waiting(string words)
    {
        var row = new DockPanel();
        var spinner = new Spinner(BellTheme.Secondary, 16) { Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center };
        DockPanel.SetDock(spinner, Dock.Left); row.Children.Add(spinner); row.Children.Add(Words(words, 12, BellTheme.Muted));
        return row;
    }

    private static TextBlock Words(string text, double size, IBrush color, FontWeight weight = FontWeight.Normal)
    {
        var block = MacUi.Text(text, size, color, weight); block.TextWrapping = TextWrapping.Wrap; return block;
    }
}
