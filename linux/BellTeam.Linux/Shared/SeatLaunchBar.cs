using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux;

// Mac ConversationView top inset: a member's seat launch notice right under the toolbar band, red, up to 3 lines.
// When the notice asks for the AI login on the member's terminal, the AI authentication button opens that terminal's login screen (harness-auth ?terminalId=), so the Owner never goes to SSH.
// loginOnly (Android): shown only for such a notice; the phone list row already carries the line. Android links this file as it is.
internal sealed class SeatLaunchBar : Border
{
    private readonly TextBlock text = new() { Foreground = BellTheme.Red, FontSize = 13, LineHeight = 18, MaxLines = 3, TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly Button login = new() { Classes = { "plain" }, Content = LinuxStrings.SettingsPages_AiPageAsync_1, Background = BellTheme.ProminentFill, Foreground = Brushes.White, HorizontalAlignment = HorizontalAlignment.Left, Margin = new Thickness(0, 6, 0, 2), IsVisible = false };
    private readonly bool loginOnly;
    private LinuxWorkspace? workspace;
    private Func<Window?>? owner;
    public SeatLaunchBar(bool loginOnly = false)
    {
        this.loginOnly = loginOnly;
        Background = new SolidColorBrush(Color.Parse("#CCFFFFFF")); Padding = new Thickness(16, 6); Child = new StackPanel { Children = { text, login } }; IsVisible = false;
        AutomationProperties.SetName(this, LinuxStrings.MainWindow_SeatLaunchBar_1); AutomationProperties.SetName(login, LinuxStrings.SettingsPages_AiPageAsync_1);
        login.Click += (_, _) => { if (workspace is { Selected.SeatLaunchLogin: var (terminalId, harness) }) _ = HarnessAuthenticationWindow.OpenForTerminalAsync(workspace, owner?.Invoke(), harness, terminalId); };
    }
    public void Attach(LinuxWorkspace next, Func<Window?> ownerWindow)
    {
        workspace = next; owner = ownerWindow;
        next.PropertyChanged += (_, args) => { if (args.PropertyName == nameof(LinuxWorkspace.Selected)) Post(Update); };
        Update();
    }
    private static void Post(Action action) { if (Dispatcher.UIThread.CheckAccess()) action(); else Dispatcher.UIThread.Post(action); }
    private void Update()
    {
        var entry = workspace?.Selected; var canLogin = entry?.SeatLaunchLogin is not null;
        var line = loginOnly && !canLogin ? null : entry?.SeatLaunchLine;
        text.Text = line ?? ""; login.IsVisible = canLogin && line is not null; IsVisible = line is not null;
    }
}
