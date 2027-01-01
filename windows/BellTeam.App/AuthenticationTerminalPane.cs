using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Media;
using BellTeam.Core;

namespace BellTeam.App;

// Live-PTY login (usage u4): the official CLI's redacted screen plus the controls that reach it. One object per view, so a redraw
// replaces the text in place and never takes focus from the field. Success is never read from the screen: only the snapshot status decides.
internal sealed class AuthenticationTerminalPane : StackPanel
{
    private readonly Func<string?, string?, bool, Task> send;
    private readonly TextBox screen = new()
    {
        IsReadOnly = true, FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 12, TextWrapping = TextWrapping.Wrap, MaxHeight = 320, Padding = new Thickness(8),
        VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto
    };
    private readonly TextBlock starting = MacUi.Text(AppStrings.AuthGuide_TerminalStarting, 12, MacUi.Muted);
    private readonly StackPanel controls = new();
    private readonly TextBox input = new() { Padding = new Thickness(8, 6, 8, 6), FontFamily = new FontFamily("Cascadia Mono, Consolas"), FontSize = 13 };
    private readonly OneSend line = new();
    // send(text, key, submit): the caller owns the session id and the request; a refusal is its to show.
    public AuthenticationTerminalPane(Func<string?, string?, bool, Task> send, Brush ink, Brush surface)
    {
        this.send = send; Margin = new Thickness(0, 10, 0, 0);
        screen.Foreground = ink; screen.Background = surface; screen.BorderBrush = Brushes.Transparent;
        System.Windows.Automation.AutomationProperties.SetAutomationId(screen, "harness-auth-terminal"); System.Windows.Automation.AutomationProperties.SetName(screen, "terminal");
        starting.Visibility = Visibility.Collapsed; Children.Add(screen); Children.Add(starting); Children.Add(controls);
        System.Windows.Automation.AutomationProperties.SetAutomationId(input, "harness-auth-terminal-input"); System.Windows.Automation.AutomationProperties.SetName(input, AppStrings.HarnessAuthenticationWindow_Render_10);
        input.Margin = new Thickness(0, 8, 0, 0); input.KeyDown += async (_, args) => { if (args.Key != Key.Enter) return; args.Handled = true; await SendTextAsync(); };
        var row = new DockPanel { LastChildFill = true }; var go = new Button { Content = AppStrings.HarnessAuthenticationWindow_Render_11, Margin = new Thickness(8, 8, 0, 0), Padding = new Thickness(12, 4, 12, 4) };
        System.Windows.Automation.AutomationProperties.SetAutomationId(go, "harness-auth-terminal-send"); go.Click += async (_, _) => await SendTextAsync();
        DockPanel.SetDock(go, Dock.Right); row.Children.Add(go); row.Children.Add(input); controls.Children.Add(row);
        var keys = new WrapPanel { Margin = new Thickness(0, 6, 0, 0) };
        foreach (var key in AuthenticationTerminal.Keys)
        {
            var button = new Button { Content = key, Margin = new Thickness(0, 0, 6, 6), Padding = new Thickness(10, 3, 10, 3), Focusable = false };
            System.Windows.Automation.AutomationProperties.SetAutomationId(button, "harness-auth-key-" + key); System.Windows.Automation.AutomationProperties.SetName(button, key); button.Click += async (_, _) => await SendAsync(null, key, false); keys.Children.Add(button);
        }
        controls.Children.Add(keys);
    }
    public string ScreenText => screen.Text;
    public void ClearInput() => input.Clear();
    // The screen is shown for any state that has one (a failed login keeps its last screen); the controls only while the session takes input.
    public void Show(AuthenticationState auth)
    {
        if (auth.Terminal is not { } terminal) return;
        // The PTY pads its rows: leading blank rows and trailing space are never drawn.
        var text = string.Join('\n', terminal.Screen.Split('\n').SkipWhile(string.IsNullOrWhiteSpace)).TrimEnd();
        if (screen.Text != text) { screen.Text = text; screen.ScrollToEnd(); }
        screen.Visibility = text.Length == 0 ? Visibility.Collapsed : Visibility.Visible; starting.Visibility = text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        controls.Visibility = auth.CanType ? Visibility.Visible : Visibility.Collapsed;
    }
    // Control characters are refused by the server; an empty line is the Enter key (a default answer).
    private Task SendTextAsync()
    {
        var text = new string(input.Text.Where(character => !char.IsControl(character)).ToArray());
        return text.Length == 0 ? SendAsync(null, "Enter", false) : SendAsync(text, null, true);
    }
    private async Task SendAsync(string? text, string? key, bool submit)
    {
        if (line.Sending) return;
        line.Begin(); var typed = text is not null; if (typed) input.Clear(); controls.IsEnabled = false;
        try { await send(text, key, submit); }
        finally { line.End(); controls.IsEnabled = true; if (typed || key is "Enter") input.Focus(); }
    }
}
