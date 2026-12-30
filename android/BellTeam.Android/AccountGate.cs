using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using BellTeam.Linux;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Android;

// First run of an official app (app-sessions.md 7e, Tronie's ruling): sign in, buy or be handed a contract, and only then connect a server. This screen is the account card with one way on.
public sealed class AccountGate : ScrollViewer, IDisposable
{
    protected override Type StyleKeyOverride => typeof(ScrollViewer);   // without it a subclass gets no scrolling template
    private readonly CancellationTokenSource life = new();
    public void Dispose() { life.Cancel(); life.Dispose(); }
    private readonly AccountCard card;
    public bool GoBack() => card.GoBack();   // F24
    public AccountGate(Action onContinue, Action onLeave, bool preServer)
    {
        card = new AccountCard(life.Token, firstScreen: true);
        var next = Capsule(StoreAccountText.GateNext, BellTheme.ProminentFill, Brushes.White, 12, 15, new Thickness(18, 12));
        next.HorizontalAlignment = HorizontalAlignment.Stretch; next.HorizontalContentAlignment = HorizontalAlignment.Center; next.Margin = new Thickness(0, 18, 0, 0); next.IsVisible = card.Entitled;
        next.Click += (_, _) => onContinue();
        card.EntitledChanged += () => next.IsVisible = card.Entitled;
        var column = new StackPanel { Children = { card } };
        if (preServer) column.Children.Add(Text(LinuxStrings.AccountGate_SelfHost, 13, BellTheme.Muted, null, new Thickness(12, 14, 12, 0)));
        column.Children.Add(next);
        // Before any server: the free way in (guide chat, reading, export). After a connection (revocation): reading and export (F10).
        var leave = Capsule(preServer ? LinuxStrings.AccountGate_ContinueFree : LinuxStrings.AccountGate_ReadOnly, SettingsUi.Fill, SettingsUi.Ink, 12, 14, new Thickness(18, 12)); leave.HorizontalAlignment = HorizontalAlignment.Stretch; leave.HorizontalContentAlignment = HorizontalAlignment.Center; leave.Margin = new Thickness(0, 14, 0, 0); leave.IsVisible = !card.Entitled; leave.Click += (_, _) => onLeave(); column.Children.Add(leave);
        leave.Content = new TextBlock { Text = (string)leave.Content!, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center };   // long in every language: wrap, never clip
        card.EntitledChanged += () => leave.IsVisible = !card.Entitled;
        if (preServer)
        {
            leave.Name = "first-screen-free-start";
            var caption = Text(LinuxStrings.AccountGate_FreeCaption, 12, BellTheme.Muted, null, new Thickness(12, 8, 12, 0)); caption.TextAlignment = TextAlignment.Center; caption.TextWrapping = TextWrapping.Wrap;
            caption.IsVisible = !card.Entitled; card.EntitledChanged += () => caption.IsVisible = !card.Entitled; column.Children.Add(caption);
        }
        Content = new Border { Padding = new Thickness(16, 40, 16, 24), Background = SettingsUi.Canvas, Child = column };
    }
}
