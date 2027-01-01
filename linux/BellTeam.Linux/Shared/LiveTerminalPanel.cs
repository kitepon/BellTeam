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
    private readonly Border box;
    private readonly TextBox text = new() { PlaceholderText = LinuxStrings.OnboardingView_code_1, FontSize = 13, FontFamily = BellTheme.Mono, Margin = new Thickness(0, 10, 0, 0) };
    private readonly StackPanel controls = new();
    public LiveTerminalPanel(Func<string, bool, Task> sendText, Func<string, Task> sendKey)
    {
        scroll = new ScrollViewer { MaxHeight = 320, MinHeight = 120, HorizontalScrollBarVisibility = OperatingSystem.IsAndroid() ? ScrollBarVisibility.Disabled : ScrollBarVisibility.Auto, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Content = screen };
        if (OperatingSystem.IsAndroid()) screen.TextWrapping = TextWrapping.Wrap;   // a phone card cuts OAuth URLs off at its edge
        AutomationProperties.SetName(screen, LinuxStrings.HarnessAuthenticationWindow_Render_14); screen.Name = "harness-auth-terminal";
        AutomationProperties.SetName(text, LinuxStrings.OnboardingView_code_1); text.Name = "harness-auth-terminal-input";
        box = new Border { Background = BellTheme.ButtonFill, CornerRadius = new CornerRadius(8), Child = scroll, IsVisible = false };
        Children.Add(box);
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
        // Aiterm sends the whole viewport: without this, ScrollToEnd lands on the blank rows below the text and the box looks empty.
        var drawn = Drawable(terminal.Screen.TrimEnd().TrimStart('\n'), OperatingSystem.IsAndroid());
        var starting = drawn.Length == 0 && alive;
        screen.Text = starting ? LinuxStrings.GuidedAuth_StartingCli : drawn; screen.Foreground = starting ? BellTheme.Muted : BellTheme.Ink;
        box.IsVisible = screen.Text.Length > 0; controls.IsVisible = alive; scroll.ScrollToEnd();
    }
    public void Clear() => text.Clear();
    // Android draws block elements (the CLI's banner art) as missing-glyph boxes; ASCII stand-ins keep the columns.
    internal static string Drawable(string screen, bool android) => !android ? screen
        : string.Create(screen.Length, screen, (to, from) => { for (var i = 0; i < from.Length; i++) to[i] = from[i] switch { '\u2591' => '.', >= '\u2580' and <= '\u259F' => '#', var c => c }; });
    // A poll that changed only the screen redraws in place, so the field keeps its text and focus.
    public static bool OnlyScreenChanged(AuthenticationState? before, AuthenticationState? after)
        => before?.Terminal is not null && after?.Terminal is not null && before with { Terminal = null } == after with { Terminal = null };
}
