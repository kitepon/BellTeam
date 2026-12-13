using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using BellTeam.Linux;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Android;

// First run of an official app (app-sessions.md 7e, Tronie's ruling): sign in, buy or be handed a contract, and only then connect a server. This screen is the account card with one way on.
public sealed class AccountGate : ScrollViewer
{
    private readonly AccountCard card;
    public bool GoBack() => card.GoBack();   // F24
    public AccountGate(Action onContinue, CancellationToken token, string? preview = null, Action? onReadOnly = null)
    {
        card = new AccountCard(token, firstScreen: true, preview);
        var next = Capsule(StoreAccountText.GateNext, BellTheme.ProminentFill, Brushes.White, 12, 15, new Thickness(18, 12));
        next.HorizontalAlignment = HorizontalAlignment.Stretch; next.HorizontalContentAlignment = HorizontalAlignment.Center; next.Margin = new Thickness(0, 18, 0, 0); next.IsVisible = card.Entitled;
        next.Click += (_, _) => onContinue();
        card.EntitledChanged += () => next.IsVisible = card.Entitled;
        Content = new Border { Padding = new Thickness(16, 40, 16, 24), Background = SettingsUi.Canvas, Child = new StackPanel { Children = { card, Text(LinuxStrings.AccountGate_SelfHost, 13, BellTheme.Muted, null, new Thickness(4, 14, 4, 0)), next } } };
        // F10 (Mint's ruling): an expired phone still reads and exports its conversations; only sending needs the account.
        if (onReadOnly is not null) { var read = Capsule(LinuxStrings.AccountGate_ReadOnly, SettingsUi.Fill, SettingsUi.Ink, 12, 14, new Thickness(18, 12)); read.HorizontalAlignment = HorizontalAlignment.Stretch; read.HorizontalContentAlignment = HorizontalAlignment.Center; read.Margin = new Thickness(0, 14, 0, 0); read.Click += (_, _) => onReadOnly(); ((StackPanel)((Border)Content!).Child!).Children.Add(read); }
    }
}
