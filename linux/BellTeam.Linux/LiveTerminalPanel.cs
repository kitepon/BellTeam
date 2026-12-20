using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

// The official CLI's login as a mini terminal (auth-unification-live-pty): the redacted screen Aiterm reports, a text field that always works, and the quick keys.
// Onboarding and 設定 > AIの認証 share it (Android links the same file); success is never decided here, only by the official status the owner polls.
internal sealed class LiveTerminalPanel : StackPanel
{
    private readonly SelectableTextBlock screen = new() { FontFamily = BellTheme.Mono, FontSize = 12, Foreground = BellTheme.Ink, TextWrapping = TextWrapping.NoWrap, Margin = new Thickness(10) };
    private readonly ScrollViewer scroll;
    private readonly TextBox text = new() { PlaceholderText = LinuxStrings.OnboardingView_code_1, FontSize = 13, FontFamily = BellTheme.Mono, Margin = new Thickness(0, 10, 0, 0) };
    private readonly StackPanel controls = new();
    public LiveTerminalPanel(Func<string, bool, Task> sendText, Func<string, Task> sendKey)
    {
        scroll = new ScrollViewer { MaxHeight = 320, MinHeight = 120, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Content = screen };
        AutomationProperties.SetName(screen, LinuxStrings.HarnessAuthenticationWindow_Render_14); screen.Name = "harness-auth-terminal";
        AutomationProperties.SetName(text, LinuxStrings.OnboardingView_code_1); text.Name = "harness-auth-input";
        Children.Add(new Border { Background = BellTheme.ButtonFill, CornerRadius = new CornerRadius(8), Child = scroll });
        void Send() { var value = text.Text ?? ""; if (value.Length == 0) return; text.Clear(); _ = sendText(value, true); }
        // An empty Enter is the Enter key (as on Windows).
        text.KeyDown += (_, args) => { if (args.Key == Key.Enter) { args.Handled = true; if ((text.Text ?? "").Length == 0) _ = sendKey("Enter"); else Send(); } };
        controls.Children.Add(text);
        var send = MacUi.Bordered(LinuxStrings.HarnessAuthenticationWindow_Render_16, Send); send.HorizontalAlignment = HorizontalAlignment.Left; send.Margin = new Thickness(0, 10, 0, 0); controls.Children.Add(send);
        var keys = new WrapPanel { Margin = new Thickness(0, 6, 0, 0) };
        foreach (var key in AuthenticationTerminal.Keys) { var button = MacUi.Bordered(key, () => _ = sendKey(key)); button.Margin = new Thickness(0, 4, 8, 4); keys.Children.Add(button); }
        controls.Children.Add(keys); Children.Add(controls);
    }
    // alive: the CLI still runs, so input is meaningful; a finished (failed) screen stays readable without controls.
    public void Update(AuthenticationTerminal terminal, bool alive)
    {
        screen.Text = terminal.Screen; controls.IsVisible = alive; scroll.ScrollToEnd();
    }
    public void Clear() => text.Clear();
    // A poll that changed only the screen redraws in place, so the field keeps its text and focus.
    public static bool OnlyScreenChanged(AuthenticationState? before, AuthenticationState? after)
        => before?.Terminal is not null && after?.Terminal is not null && before with { Terminal = null } == after with { Terminal = null };
}
