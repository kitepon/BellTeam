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

    public LinuxAccountGate(Action onContinue, string? previewQr = null, Action? onReadOnly = null)
    {
        Card = new LinuxAccountCard(life.Token, firstScreen: true, previewQr);
        var next = MacUi.Prominent(StoreAccountText.GateNext, onContinue); next.HorizontalAlignment = HorizontalAlignment.Center; next.Margin = new Thickness(0, 18, 0, 0); next.IsVisible = Card.Entitled;
        Card.EntitledChanged += () => next.IsVisible = Card.Entitled;
        // F8: before any sign-in or purchase, say what the app needs (a server of one's own and one's own AI accounts).
        var column = new StackPanel { Children = { Card, SettingsUi.Text(LinuxStrings.AccountGate_SelfHost, 13, BellTheme.Muted, null, new Thickness(4, 14, 4, 0)), next } };
        // F10 (Mint's ruling): an expired device still reads and exports its conversations; only sending needs the account.
        if (onReadOnly is not null) { var read = MacUi.Bordered(LinuxStrings.AccountGate_ReadOnly, onReadOnly); read.HorizontalAlignment = HorizontalAlignment.Center; read.Margin = new Thickness(0, 14, 0, 0); column.Children.Add(read); }
        Children.Add(Scroll(column, 520, new Thickness(30, 40)));
    }

    public void Dispose() { life.Cancel(); life.Dispose(); }
}
