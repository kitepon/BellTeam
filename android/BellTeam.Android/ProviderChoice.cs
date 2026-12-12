using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using BellTeam.Core;
using Kitepon.LoginBilling;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Android;

// Contract 1.75 11.12: the first sign-in never has a default provider; the person picks Apple or Google. One control sits in the settings account card (beside ApprovePanel and the role card), so every path that signs in
// there (the approve panel's answer, the role card's replacement-code answer) asks through it wherever it runs. Empty until asked.
public sealed class ProviderChoice : StackPanel
{
    private static ProviderChoice? shown;
    private TaskCompletionSource<string?>? choosing;

    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e) { base.OnAttachedToVisualTree(e); shown = this; }
    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e) { if (shown == this) shown = null; base.OnDetachedFromVisualTree(e); }

    // The provider the person picked; closing the question ends the sign-in as the person's own choice (signin_cancelled says nothing). No card on screen = the sign-in cannot ask, so it says so (signin_required).
    public static Task<string> AskAsync() => (shown ?? throw new LoginBillingException("signin_required", 0, null)).PickAsync();

    private async Task<string> PickAsync()
    {
        var pick = choosing = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously); Dispatcher.UIThread.Post(Render);
        try { return await pick.Task ?? throw new LoginBillingException("signin_cancelled", 0, null); } finally { choosing = null; Dispatcher.UIThread.Post(Render); }
    }

    private void Render()
    {
        Children.Clear();
        if (choosing is not { } pick) return;
        Children.Add(Text(LocalFormText.FirstSignIn, 13, Secondary, null, new Thickness(0, 8, 0, 8)));   // Apple's rule: its button is black and the first
        Children.Add(Way(SignInText.Apple, Brushes.Black, Brushes.White, () => pick.TrySetResult("apple")));
        Children.Add(Way(SignInText.Google, Brushes.White, Ink, () => pick.TrySetResult("google")));
        var stop = Capsule(LocalFormText.Cancel, Fill, Ink, 12, 14, new Thickness(16, 10)); stop.HorizontalAlignment = HorizontalAlignment.Left; stop.Margin = new Thickness(0, 12, 0, 0); stop.Click += (_, _) => pick.TrySetResult(null);
        Children.Add(stop);
    }

    private static Button Way(string label, IBrush background, IBrush foreground, Action choose)
    {
        var button = Capsule(label, background, foreground, 12, 14, new Thickness(16, 10)); button.FontWeight = FontWeight.SemiBold; button.HorizontalAlignment = HorizontalAlignment.Stretch; button.HorizontalContentAlignment = HorizontalAlignment.Center; button.Margin = new Thickness(0, 12, 0, 0);
        if (background == Brushes.White) { button.BorderBrush = Hairline; button.BorderThickness = new Thickness(1); }
        button.Click += (_, _) => choose();
        return button;
    }
}
