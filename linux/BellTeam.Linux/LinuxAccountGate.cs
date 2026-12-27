using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

// First run of an official app (app-sessions.md 7e, Tronie's ruling; the same order as Android): sign in, be handed a contract, and only then connect a server. The screen is the account card with one way on.
internal sealed class LinuxAccountGate : StartupBackdrop, IDisposable
{
    private readonly CancellationTokenSource life = new();
    public LinuxAccountCard Card { get; }

    public LinuxAccountGate(Action onContinue, Action onLeave, bool preServer = false)
    {
        Card = new LinuxAccountCard(life.Token, firstScreen: true);
        var next = MacUi.Prominent(StoreAccountText.GateNext, onContinue); next.HorizontalAlignment = HorizontalAlignment.Center; next.Margin = new Thickness(0, 18, 0, 0); next.IsVisible = Card.Entitled;
        Card.EntitledChanged += () => next.IsVisible = Card.Entitled;
        // Before any server: say what the app needs (F8) and offer the free way in. After a connection (revocation): reading and export stay (F10).
        var column = new StackPanel { Children = { Card } };
        if (preServer) column.Children.Add(SettingsUi.Text(LinuxStrings.AccountGate_SelfHost, 13, BellTheme.Muted, null, new Thickness(4, 14, 4, 0)));
        column.Children.Add(next);
        var way = preServer ? LinuxStrings.AccountGate_ContinueFree : LinuxStrings.AccountGate_ReadOnly;
        var leave = MacUi.Bordered(way, onLeave); leave.HorizontalAlignment = HorizontalAlignment.Center; leave.Margin = new Thickness(0, 14, 0, 0); leave.IsVisible = !Card.Entitled; column.Children.Add(leave);
        leave.Content = new TextBlock { Text = way, FontSize = 13, FontWeight = FontWeight.Normal, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center };   // long in every language: wrap, never clip
        Card.EntitledChanged += () => leave.IsVisible = !Card.Entitled;
        if (preServer)
        {
            leave.Name = "first-screen-free-start";
            var caption = MacUi.Text(LinuxStrings.AccountGate_FreeCaption, 12, BellTheme.Muted, margin: new Thickness(4, 8, 4, 0)); caption.TextAlignment = TextAlignment.Center; caption.TextWrapping = TextWrapping.Wrap;
            caption.IsVisible = !Card.Entitled; Card.EntitledChanged += () => caption.IsVisible = !Card.Entitled; column.Children.Add(caption);
        }
        Children.Add(Scroll(column, 520, new Thickness(30, 40)));
    }

    public void Dispose() { life.Cancel(); life.Dispose(); }
}
