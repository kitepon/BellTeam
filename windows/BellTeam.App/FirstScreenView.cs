using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

/// <summary>
/// The first screen of a device that is not yet approved (the Owner 2026-11-24: the parent-approval process on the first screen, 決裁箱 0.2.2 as the model; the same on every client).
/// Before sign-in: the app's name, one line of purpose, the Owner's first-sign-in text and the two sign-in buttons. While the browser signs in: that line and やめる. After sign-in: 「使っている端末の承認を待っています」, the QR,
/// its validity, the Owner's QR text and やめる (the Windows firewall note is the one addition). A device that is already paid never sees it (the gate shows サーバーにつなぐ). Draws from <see cref="AccountView"/>; the account runs the library.
/// </summary>
internal sealed class FirstScreenView : StackPanel
{
    private readonly AccountView account;
    private readonly Action? continueFree;
    public FirstScreenView(AccountView account, Action? continueFree = null) { this.account = account; this.continueFree = continueFree; HorizontalAlignment = HorizontalAlignment.Center; MaxWidth = 520; Margin = new Thickness(24); account.Changed += Render; Render(); }

    private void Render()
    {
        Children.Clear();
        if (account.Request is { } request) { Approval(request.Qr, request.ExpiresAt, request.Code, account.Take, request.BoundCodeAsync); Footer(true); return; }
        var hero = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 20, 0, 22) };
        // The BellTeam app icon, the same image as Apple's, with rounded corners.
        var icon = new Image { Source = EmbeddedAsset.Icon(176), Width = 88, Height = 88, Stretch = Stretch.Uniform, HorizontalAlignment = HorizontalAlignment.Center, SnapsToDevicePixels = true };
        RoundClip.Apply(icon, 20); System.Windows.Automation.AutomationProperties.SetAutomationId(icon, "first-screen-icon"); hero.Children.Add(icon);
        var name = Text(LocalFormText.AppName, 34, Ink, FontWeights.Bold, new Thickness(0, 14, 0, 0)); name.HorizontalAlignment = HorizontalAlignment.Center; hero.Children.Add(name);
        var purpose = Text(LocalFormText.Purpose, 16, Muted, null, new Thickness(0, 6, 0, 0)); purpose.HorizontalAlignment = HorizontalAlignment.Center; purpose.TextAlignment = TextAlignment.Center; hero.Children.Add(purpose);
        var needs = Text(AppStrings.Audit_FirstScreenNeeds, 13, Ink, null, new Thickness(0, 12, 0, 0)); needs.TextAlignment = TextAlignment.Center; needs.HorizontalAlignment = HorizontalAlignment.Center; System.Windows.Automation.AutomationProperties.SetAutomationId(needs, "first-screen-needs"); hero.Children.Add(needs);
        Children.Add(hero);
        var card = new StackPanel();
        if (account.SigningInWithBrowser)
        {
            // contract 1.73: a spinner while the sign-in runs, beside the sentence that names the step.
            var waiting = new StackPanel { Orientation = Orientation.Horizontal };
            waiting.Children.Add(new Spinner { Margin = new Thickness(0, 0, 10, 0), VerticalAlignment = VerticalAlignment.Center });
            waiting.Children.Add(Text(SignInText.Waiting, 15, Ink, FontWeights.SemiBold)); card.Children.Add(waiting);
            card.Children.Add(Button(SignInText.Cancel, Fill, Ink, account.CancelBrowser, "first-screen-cancel"));
        }
        else
        {
            var first = Text(LocalFormText.FirstSignInChildOnly, 14, Muted); System.Windows.Automation.AutomationProperties.SetAutomationId(first, "first-screen-first-signin"); card.Children.Add(first);
            card.Children.Add(Button(SignInText.Apple, System.Windows.Media.Brushes.Black, System.Windows.Media.Brushes.White, () => _ = account.StartAsync("apple"), "first-screen-apple"));
            card.Children.Add(Button(SignInText.Google, System.Windows.Media.Brushes.White, Ink, () => _ = account.StartAsync("google"), "first-screen-google", bordered: true));
            // contract 1.73: the outcome of the pressed button stands right under the two buttons, inside the card.
            if (account.Sentence is { } sentence) { var failed = Text(sentence, 13, Red, null, new Thickness(0, 12, 0, 0)); System.Windows.Automation.AutomationProperties.SetAutomationId(failed, "first-screen-error"); card.Children.Add(failed); }
        }
        var holder = Card(card); holder.Padding = new Thickness(20); Children.Add(holder);
        Footer(!account.SigningInWithBrowser && account.KeptSignIn);
    }

    // F10/F5: the free way in (guide chat, reading and export need no subscription), a compact way out once signed in, and the legal links of the store listing.
    private void Footer(bool signedIn)
    {
        if (continueFree is not null)
        {
            Children.Add(Button(AppStrings.FirstScreen_ContinueFree, Fill, Ink, continueFree, "first-screen-continue-free", bordered: true));
            var scope = Text(AppStrings.FirstScreen_FreeScope, 12, Muted, null, new Thickness(0, 6, 0, 0)); scope.TextAlignment = TextAlignment.Center; scope.HorizontalAlignment = HorizontalAlignment.Center;
            System.Windows.Automation.AutomationProperties.SetAutomationId(scope, "first-screen-free-scope"); Children.Add(scope);
        }
        if (signedIn)
        {
            var exit = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 6, 0, 0) };
            var out_ = Capsule(StoreAccountText.SignOut, Fill, Ink, 12, 13, new Thickness(12, 7, 12, 7)); out_.Margin = new Thickness(4, 0, 4, 0); System.Windows.Automation.AutomationProperties.SetAutomationId(out_, "first-screen-signout");
            out_.Click += (_, _) => { if (ConfirmationWindow.Ask(AppStrings.Audit_SignOutTitle, AppStrings.Audit_SignOutMessage)) account.SignOutNow(); }; exit.Children.Add(out_);
            if (account.Delete is { } delete) { var del = Capsule(AccountDeletionText.Button, Fill, Red, 12, 13, new Thickness(12, 7, 12, 7)); del.Margin = new Thickness(4, 0, 4, 0); System.Windows.Automation.AutomationProperties.SetAutomationId(del, "first-screen-delete"); del.Click += (_, _) => delete(); exit.Children.Add(del); }
            Children.Add(exit);
        }
        var legal = new TextBlock { FontSize = 12, Foreground = Ink, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 14, 0, 0) };
        System.Windows.Automation.AutomationProperties.SetAutomationId(legal, "first-screen-legal");
        foreach (var (label, url) in new[] { (AppStrings.FirstScreen_Terms, LocalFormText.TermsUrl), (AppStrings.FirstScreen_Privacy, LocalFormText.PrivacyUrl), (AppStrings.FirstScreen_Support, LocalFormText.SupportUrl) })
        {
            if (legal.Inlines.Count > 0) legal.Inlines.Add(new System.Windows.Documents.Run("  ·  "));
            var link = new System.Windows.Documents.Hyperlink(new System.Windows.Documents.Run(label)) { Foreground = Ink };
            link.Click += (_, _) => { try { System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(url) { UseShellExecute = true }); } catch (Exception) { } };
            legal.Inlines.Add(link);
        }
        Children.Add(legal);
    }

    // After sign-in, the device is not approved yet: the QR a parent device reads (the library's join link), how long it is good for, the Owner's words, やめる.
    internal void ShowApproval(string qr, DateTimeOffset expiry, string? code = null, Func<string, Task<string?>>? take = null, Func<CancellationToken, Task<string>>? boundCode = null) { Children.Clear(); Approval(qr, expiry, code, take, boundCode); }   // the screen a request on the account draws (the library makes the request after a real sign-in)
    private void Approval(string qr, DateTimeOffset expiry, string? code, Func<string, Task<string?>>? take, Func<CancellationToken, Task<string>>? boundCode = null)
    {
        var title = Text(LocalFormText.WaitingTitle, 24, Ink, FontWeights.Bold, new Thickness(0, 12, 0, 0)); title.TextAlignment = TextAlignment.Center; title.HorizontalAlignment = HorizontalAlignment.Center;
        System.Windows.Automation.AutomationProperties.SetAutomationId(title, "first-screen-waiting-title"); Children.Add(title);
        Children.Add(new QrView(qr, 280, LocalFormText.QrLabel) { HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 12, 0, 8) });
        var valid = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center };
        valid.Children.Add(new Spinner { Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center });
        valid.Children.Add(Text(LocalFormText.ValidUntil(expiry), 14, Muted)); Children.Add(valid);
        ChildJoinView.AddCodeBlock(this, code, "first-screen", boundCode, qr, LocalFormText.CodeHint);   // right under the QR, before the sentence: it must show without scrolling
        var guidance = Text(LocalFormText.Qr, 15, Ink, FontWeights.SemiBold, new Thickness(0, 14, 0, 0)); System.Windows.Automation.AutomationProperties.SetAutomationId(guidance, "first-screen-qr-guidance"); Children.Add(guidance);
        // The return link (lbr1) pasted by hand: the way in when the phone's reply over the LAN cannot reach this PC (the same field as Settings, Apple, Android and Linux).
        if (take is not null) LocalRequestView.AddPaste(this, take, (label, click) => Button(label, Fill, Ink, () => _ = click(), "first-screen-paste", bordered: true), "first-screen");
        foreach (var note in NetworkNotes.Lines()) Children.Add(Text(note, 12, Muted, null, new Thickness(0, 8, 0, 0)));
        var cancel = Button(LocalFormText.Cancel, Fill, Ink, account.CancelBrowser, "first-screen-cancel"); cancel.HorizontalAlignment = HorizontalAlignment.Center; Children.Add(cancel);
    }

    internal static Button Button(string label, Brush background, Brush foreground, Action click, string id, bool bordered = false)
    {
        var button = Capsule(label, background, foreground, 14, 15, new Thickness(18, 13, 18, 13));
        button.Content = new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap, TextAlignment = TextAlignment.Center };   // long in every language: wrap, never clip
        button.FontWeight = FontWeights.SemiBold; button.HorizontalAlignment = HorizontalAlignment.Stretch; button.Margin = new Thickness(0, 14, 0, 0);
        if (bordered) { button.BorderBrush = Secondary;   /* F1/H1: the white Google button's edge must show on the card */ button.BorderThickness = new Thickness(1); }
        System.Windows.Automation.AutomationProperties.SetName(button, label); System.Windows.Automation.AutomationProperties.SetAutomationId(button, id);
        button.Click += (_, _) => click();
        return button;
    }
}
