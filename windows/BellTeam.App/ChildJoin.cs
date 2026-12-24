using System.Windows;
using System.Windows.Controls;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

internal enum ChildJoinPhase { NotJoined, Waiting, Failed, Joined }

/// <summary>
/// The port of the 決裁箱 window's child join (child-join.md "The port"): the Approval Box component's joinState and its three calls, as the window needs them. The window never signs in or holds a credential itself.
/// Join(provider) is requestJoin(provider) (apple | google; the library signs in on this device; null = 「もう一度つなぐ」 after a failure, with the provider of the last try, which the adapter keeps); CancelJoin and Leave are cancelJoin and leave.
/// </summary>
internal interface IChildJoin
{
    ChildJoinPhase Phase { get; }
    /// <summary>The browser sign-in of requestJoin runs (still NotJoined).</summary>
    bool SigningIn { get; }
    /// <summary>Waiting: the library's join link (the QR) and when the offer ends.</summary>
    string? QrLink { get; }
    DateTimeOffset? ExpiresAt { get; }
    /// <summary>Failed: the library's own code; never shown, only other_account has its own sentence.</summary>
    string? FailedCode { get; }
    /// <summary>Waiting: the join code (a link with an identity token) the person may copy beside the QR; null when the library gave none.</summary>
    string? Code { get; }
    /// <summary>Waiting: asks the library for the join code of this request (login-billing 1.60: a keyed request has none until the person asks). Cancelling leaves the request and the QR waiting.</summary>
    Task<string> BoundCodeAsync(CancellationToken ct);
    /// <summary>Failed: the library's own Japanese text for a local-network cause (local_network_denied, not_answering, unreachable_same_wifi); null for any other failure.</summary>
    string? Words { get; }
    /// <summary>The parent removed this device while it was joined (a /v1 401): NotJoined, with the word for it.</summary>
    bool Removed { get; }
    /// <summary>Joined, but the component says this build cannot read /v1.</summary>
    bool UpdateRequired { get; }
    event Action? Changed;
    Task JoinAsync(string? provider);
    void CancelJoin();
    Task LeaveAsync();
}

/// <summary>
/// The one screen of a window that is not joined (child-join.md): the first-screen approval view's shape. NotJoined: title, lead, the first screen's sign-in (Apple, Google); signing in: its waiting line and やめる;
/// Waiting: title, the QR, 「H:mm まで有効」, the QR text (LocalFormText.Qr), やめる; Failed: the sentence and もう一度つなぐ; removed by the parent (notJoined(removed), a clean start): its sentence above the not-joined screen's Apple and Google buttons. Never a parent's 「ほかの端末を追加する」, a purchase or a plan.
/// </summary>
internal sealed class ChildJoinView : StackPanel
{
    internal ChildJoinView(IChildJoin join)
    {
        HorizontalAlignment = HorizontalAlignment.Center; MaxWidth = 520; Margin = new Thickness(24, 36, 24, 24);
        if (join is { Phase: ChildJoinPhase.Waiting, QrLink: { } link, ExpiresAt: { } until }) { Waiting(join, link, until); return; }
        var title = Text(ChildJoinText.Title, 24, Ink, FontWeights.Bold); title.HorizontalAlignment = HorizontalAlignment.Center; Children.Add(title);
        var lead = Text(ChildJoinText.Lead, 15, Muted, null, new Thickness(0, 8, 0, 18)); lead.TextAlignment = TextAlignment.Center; lead.HorizontalAlignment = HorizontalAlignment.Center; Children.Add(lead);
        var card = new StackPanel();
        if (join.Phase == ChildJoinPhase.Failed) card.Children.Add(Id(Text(ChildJoinText.FailedLine(join.FailedCode, join.Words), 13, Red), "child-join-failed"));
        else if (join.Removed) card.Children.Add(Id(Text(ChildJoinText.Removed, 14, Ink, FontWeights.SemiBold), "child-join-removed"));
        if (join.SigningIn)
        {
            card.Children.Add(Text(SignInText.Waiting, 15, Ink, FontWeights.SemiBold));
            card.Children.Add(FirstScreenView.Button(ChildJoinText.LeaveNo, Fill, Ink, join.CancelJoin, "child-join-cancel"));
        }
        else if (join.Phase == ChildJoinPhase.Failed)
            card.Children.Add(FirstScreenView.Button(ChildJoinText.ConnectAgain, System.Windows.Media.Brushes.Black, System.Windows.Media.Brushes.White, () => _ = join.JoinAsync(null), "child-join-again"));
        else
        {
            card.Children.Add(Id(Text(LocalFormText.FirstSignInChildOnly, 14, Muted), "child-join-first-signin"));
            card.Children.Add(FirstScreenView.Button(SignInText.Apple, System.Windows.Media.Brushes.Black, System.Windows.Media.Brushes.White, () => _ = join.JoinAsync("apple"), "child-join-apple"));
            card.Children.Add(FirstScreenView.Button(SignInText.Google, System.Windows.Media.Brushes.White, Ink, () => _ = join.JoinAsync("google"), "child-join-google", bordered: true));
        }
        var holder = Card(card); holder.Padding = new Thickness(20); Children.Add(holder);
    }

    private void Waiting(IChildJoin join, string link, DateTimeOffset until)
    {
        var title = Text(ChildJoinText.WaitingTitle, 24, Ink, FontWeights.Bold); title.TextAlignment = TextAlignment.Center; title.HorizontalAlignment = HorizontalAlignment.Center; Id(title, "child-join-waiting-title"); Children.Add(title);
        Children.Add(new QrView(link, 280, ChildJoinText.QrLabel) { HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 12, 0, 8) });
        var valid = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center };
        valid.Children.Add(new Spinner { Margin = new Thickness(0, 0, 8, 0), VerticalAlignment = VerticalAlignment.Center });
        valid.Children.Add(Id(Text(LocalFormText.ValidUntil(until), 14, Muted), "child-join-valid")); Children.Add(valid);
        AddCodeBlock(this, join.Code, "child-join", join.BoundCodeAsync, link, ChildJoinText.CodeLead);   // right under the QR, before the sentence: it must show without scrolling
        var guidance = Text(LocalFormText.Qr, 15, Ink, FontWeights.SemiBold, new Thickness(0, 14, 0, 0)); Id(guidance, "child-join-qr-guidance"); Children.Add(guidance);
        var cancel = FirstScreenView.Button(ChildJoinText.LeaveNo, Fill, Ink, join.CancelJoin, "child-join-cancel"); cancel.HorizontalAlignment = HorizontalAlignment.Center; Children.Add(cancel);
    }

    /// <summary>The join code beside the QR: read-only text the person can select, and one button that copies it (the same code the QR carries; the parent app takes it pasted).</summary>
    private static (string Key, string Code)? made;   // the code the person asked for, kept while the same QR is on screen (a repaint must not lose it); a new QR drops it

    /// <summary>boundCode + qr: no plain code (a keyed request) -> the button that asks for it (the same code the QR carries; contract 1.70 s11.12, 1.60).</summary>
    internal static void AddCodeBlock(Panel into, string? code, string id, Func<CancellationToken, Task<string>>? boundCode, string? qr, string hint)   // hint: who takes the pasted code (Approval Box or the parent device); contract 1.70 s11.12: every QR screen shows its text code beside it; id = the screen's automation prefix
    {
        if (code is not { Length: > 0 } && made is { } kept && qr is not null && kept.Key == qr) code = kept.Code;
        if (code is not { Length: > 0 }) { if (boundCode is not null) AddBoundCodeButton(into, boundCode, id, qr, hint); return; }
        var lead = Text(hint, 14, Muted, null, new Thickness(0, 10, 0, 4)); Id(lead, id + "-code-lead"); into.Children.Add(lead);
        // One row (text beside the copy button) so the code stays in view under the QR in a 640 px window.
        var box = new System.Windows.Controls.TextBox { Text = code, IsReadOnly = true, TextWrapping = TextWrapping.Wrap, MaxHeight = 48, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, FontSize = 12, VerticalContentAlignment = VerticalAlignment.Center };
        System.Windows.Automation.AutomationProperties.SetName(box, ChildJoinText.CodeLabel); Id(box, id + "-code");
        var copy = FirstScreenView.Button(ChildJoinText.CopyCode, Fill, Ink, () => { try { System.Windows.Clipboard.SetText(code); } catch (Exception) { return; } }, id + "-code-copy");
        copy.HorizontalAlignment = HorizontalAlignment.Right; copy.Margin = new Thickness(8, 0, 0, 0);
        var row = new Grid(); row.ColumnDefinitions.Add(new ColumnDefinition()); row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        row.Children.Add(box); Grid.SetColumn(copy, 1); row.Children.Add(copy); into.Children.Add(row);
    }

    private static void AddBoundCodeButton(Panel into, Func<CancellationToken, Task<string>> boundCode, string id, string? qr, string hint)
    {
        var holder = new StackPanel(); var cancel = new CancellationTokenSource(); holder.Unloaded += (_, _) => cancel.Cancel();
        var failure = Text("", 13, Red, null, new Thickness(0, 6, 0, 0)); failure.Visibility = Visibility.Collapsed; Id(failure, id + "-code-make-error");
        var busy = new Spinner { Margin = new Thickness(0, 8, 0, 0), HorizontalAlignment = HorizontalAlignment.Left, Visibility = Visibility.Collapsed };
        Button? make = null;
        make = FirstScreenView.Button(ChildJoinText.CodeLabel, Fill, Ink, async () =>
        {
            make!.IsEnabled = false; busy.Visibility = Visibility.Visible; failure.Visibility = Visibility.Collapsed;
            try
            {
                var code = await boundCode(cancel.Token);
                if (cancel.IsCancellationRequested) return;
                if (qr is not null) made = (qr, code);
                holder.Children.Clear(); AddCodeBlock(holder, code, id, null, null, hint);
            }
            catch (OperationCanceledException) { }
            catch (Exception error)
            {
                // The second sign-in can fail like the first: the person's own cancel says nothing, any other failure gets its sentence (Linux's BoundCodeFailure).
                var sentence = error is Kitepon.LoginBilling.Desktop.LoginBillingException { Code: "signin_cancelled" } ? null : error is Kitepon.LoginBilling.Desktop.LoginBillingException e ? LocalFormText.Failure(e.Code, e.Status, e.Detail) : ChildJoinText.FailedLine(null);
                failure.Text = sentence ?? ""; failure.Visibility = sentence is null ? Visibility.Collapsed : Visibility.Visible;
            }
            finally { make!.IsEnabled = true; busy.Visibility = Visibility.Collapsed; }
        }, id + "-code-make");
        make.HorizontalAlignment = HorizontalAlignment.Left;
        holder.Children.Add(make); holder.Children.Add(busy); holder.Children.Add(failure); into.Children.Add(holder);
    }

    private static T Id<T>(T element, string id) where T : DependencyObject { System.Windows.Automation.AutomationProperties.SetAutomationId(element, id); return element; }
}
