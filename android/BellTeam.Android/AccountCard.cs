using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using BellTeam.Core;
using BellTeam.Linux;
using Kitepon.LoginBilling;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Android;

// a540 (login-billing contract 1.36 section 10, the local form): the subscription of this phone, laid out like the Mac 利用と課金 page (icon tile, title and one badge; the state sentence; the actions).
// A phone that holds the Play purchase is paid by its own store check and may let another device in (ApprovePanel). A phone without one shows the QR of a request; a paying phone on the same network (LAN) answers it and this phone
// keeps the end of the period. The purchase and the proof stay in the library; no e-mail or name exists anywhere.
public sealed class AccountCard : StackPanel
{
    private readonly CancellationToken token;
    private static Kitepon.LoginBilling.LocalForm? Local => AccountStore.Local;
    private LocalPaid? paid;            // an accepted reply of a paying phone
    private bool owned;                 // Play holds this phone's own paid purchase
    private ProductInfo? product;
    private LocalRequest? request;
    private CancellationTokenSource? attempt;
    private string? failure, notice;   // notice: the plain line under the status (PaidOk, or PeriodEnded when the kept period ran out); failure is the red one
    private DateTimeOffset expiry;     // when the QR stops being taken
    private bool busy, confirmingDelete;
    private readonly bool firstScreen;   // the gate of the first run (Approval Box's first screen is the model); the card in the settings keeps its own layout
    private readonly DeviceRoleCard? roleCard;   // the settings page's role card; none on the first screen, where no server holds a role yet
    private bool lookupFailed;   // Play could not be asked: the first screen then offers the check again (F15)

    private ApprovePanel? approve;
    private readonly ProviderChoice providerChoice = new();   // contract 11.12: the sign-in choice sits in this card, next to the button that asks for it (never below the role card, off screen)

    // The account gate (first run) waits for this: true while this phone's purchase or an accepted period holds.
    public bool Entitled => owned || paid is not null;
    public event Action? EntitledChanged;

    internal AccountCard(CancellationToken token, bool firstScreen = false, DeviceRoleCard? roleCard = null)
    {
        this.token = token; this.firstScreen = firstScreen; this.roleCard = roleCard; Spacing = 0;
        if (roleCard is not null) roleCard.RoleShown += Render;
        if (firstScreen && AccountStore.TakeRejectedAdd() is { } rejected) notice = LocalFormText.Failure(rejected);
        Render();
        _ = ReloadAsync();
        AccountStore.Foreground += OnForeground; token.Register(() => AccountStore.Foreground -= OnForeground);
    }

    private void OnForeground() => Dispatcher.UIThread.Post(() => { if (!busy) _ = ReloadAsync(); });

    // Every opening and every foreground: the kept reply against this device's clock, and Play's own list of this phone's purchases (an ended or refunded one is no longer owned).
    // was: whether the card was entitled before the action that just ended (RunAsync), so a purchase made inside it still raises EntitledChanged.
    private async Task ReloadAsync(bool? was = null)
    {
        if (Local is not { } local) { Render(); return; }
        var before = was ?? Entitled;
        failure = null; lookupFailed = false;
        try { paid = local.PaidUntil(); }
        catch (LoginBillingException error) { paid = null; failure = LocalFormText.Failure(error.Code, error.Reason); }
        try
        {
            owned = (await local.OwnPurchasesAsync()).Any(purchase => purchase.Products.Contains(LocalFormIds.ProductId));
            if (!owned && product is null) product = (await local.ProductDetailsAsync([LocalFormIds.ProductId], subscription: true)).FirstOrDefault();
        }
        // Nobody is buying here: a failed lookup is a status check, not a failed purchase.
        catch (LoginBillingException error) { owned = false; lookupFailed = error.Code != "product_unknown"; failure = error.Code == "product_unknown" ? StoreAccountText.Failure(error.Code, error.Reason) : LinuxStrings.PurchaseEntry_LoadAsync_1("").TrimEnd(); }
        AccountStore.OwnsPurchase = owned;
        if (owned) try { AccountStore.EnsureParentKey(); } catch (LoginBillingException error) { failure = LocalFormText.Failure(error.Code, null); }   // contract 1.73 (11.2): the parent's key is made with no sign-in
        if (token.IsCancellationRequested) return;
        if (before && !Entitled) notice = LocalFormText.PeriodEnded;
        if (before != Entitled) { EntitledChanged?.Invoke(); DeviceRoleCard.NoteRoleChanged(); }   // a new purchase made the parent key: the role card reads it
        Render();
    }

    private Func<string, Task<bool>>? taker;   // 1.60: this request's return link (lbr1) opened in this app or pasted

    private async Task RunAsync(Func<Kitepon.LoginBilling.LocalForm, Task> action)
    {
        if (busy || Local is not { } local) return;
        var was = Entitled;
        busy = true; failure = notice = null; Render();
        try { await action(local); }
        catch (OperationCanceledException) { }   // the person pressed やめる, or the screen closed
        catch (LoginBillingException error) when (error.Code == "signin_cancelled") { }   // the person's own choice says nothing
        catch (LoginBillingException error) { failure = LocalFormText.Failure(error.Code, error.Reason, error.Detail); }
        if (taker is not null) { JoinLink.Takers.Remove(taker); taker = null; } request?.Dispose(); request = null; attempt?.Dispose(); attempt = null; busy = false;
        if (!token.IsCancellationRequested) await ReloadAsync(was);
    }


    // F24: the system Back key leaves one sub-state of the card (the join form, the deletion question) instead of the whole screen; false at the card's first level.
    public bool GoBack()
    {
        if (busy) return false;
        if (joining) joining = false; else if (confirmingDelete) confirmingDelete = false; else return false;
        Render(); return true;
    }

    private bool joining;   // contract 1.68 11.12 layer 2: the child-join screen (Apple and Google), opened without any sign-in

    // Layer 1, the parent button (contract 1.74 11.12): no sign-in, no confirmation. Play's purchases are read first; an active one resumes at once (the tail ReloadAsync makes the unbound key and raises EntitledChanged),
    // otherwise the Play purchase sheet opens directly: one tap.
    private async Task ParentAsync()
    {
        await RunAsync(async local =>
        {
            async Task<bool> OwnsAsync() => (await local.OwnPurchasesAsync()).Any(purchase => purchase.Products.Contains(LocalFormIds.ProductId));
            // Contract 1.76 11.12: this press is the explicit parent start; kept once Play holds the purchase, run by the next authenticated connection (or at once).
            // OwnsPurchase first: the role card reads it at this notice, and a stale false gave this purchaser a second paste box (F8).
            void KeepStart() { AccountStore.OwnsPurchase = true; AccountStore.EnsureParentKey(); AccountStore.StartRequested = true; DeviceRoleCard.NoteRoleChanged(); }
            if (await OwnsAsync()) { KeepStart(); return; }
            product ??= (await local.ProductDetailsAsync([LocalFormIds.ProductId], subscription: true)).FirstOrDefault();
            if (product is { } offered) await local.PurchaseAsync(MainActivity.Current, offered.ProductId, (offered.Offers.FirstOrDefault(offer => offer.Phases.Any(phase => phase.PriceMicros == 0)) ?? offered.Offers.FirstOrDefault())?.OfferToken);   // Play lists only the offers this account is eligible for, in no promised order: the offer with a free phase, else the base plan
            if (await OwnsAsync()) KeepStart();
        });
        if (!Entitled && product is null && failure is null && !token.IsCancellationRequested) { failure = StoreAccountText.NotConfigured; Render(); }
    }

    // Layer 2, one try: makeRequest signs in once itself (never SignInLocalAsync first), then the QR waits for the parent device; every failure ends the try with its sentence and the next step is a new QR.
    private Task RequestAsync(string provider) => RunAsync(async local =>
    {
        attempt = CancellationTokenSource.CreateLinkedTokenSource(token); Render();
        request = await local.MakeRequestAsync(MainActivity.Current, provider, false, parentAppId: "dev.kitepon.bellbot").WaitAsync(attempt.Token); JoinLink.Takers.Add(taker = JoinLink.Taker(link => local.TakeAsync(link))); expiry = DateTimeOffset.Now.AddMinutes(BellTeam.Core.LocalForm.ListenMinutes); Render();
        var outcome = await request.AwaitOutcomeAsync().WaitAsync(attempt.Token);   // 1.63: the paying phone's reply, its signed add of this device's key kept for keys/accept (AccountStore.PendingAdd)
        if (outcome.Refused is { } refused) throw AccountStore.Refusal(refused);
        if (outcome is { Joined: true, Add: { } add }) { AccountStore.PendingAdd = add; AccountStore.StartRequested = false; }
        paid = outcome.Paid ?? throw AccountStore.Refusal("not_paid"); notice = LocalFormText.PaidOk;
    });

    private void Render()
    {
        Children.Clear();
        if (firstScreen && !Entitled && Local is not null) { RenderFirstScreen(); return; }
        RenderBody();
        if (firstScreen) { var items = Children.ToList(); Children.Clear(); var inner = new StackPanel(); inner.Children.AddRange(items); Children.Add(SettingsUi.Card(inner)); }
    }

    // The first screen while this phone is not yet approved: before sign-in the name, the one line and the Owner's sentence with the two ways in (and the purchase, which only a phone can make); once a request is open the screen that waits for the parent device.
    private void RenderFirstScreen()
    {
        if (request is { Qr: { } qr } open) { Children.Add(QrScreen(qr, Bound(open))); return; }
        // The app's own portrait above the name, 88 px with rounded corners (Windows' first screen has the same tile).
        var icon = Round.Clip(new Image { Source = EmbeddedAsset.Icon(176), Stretch = Stretch.UniformToFill, Width = 88, Height = 88 }, 22); icon.HorizontalAlignment = HorizontalAlignment.Center; icon.Margin = new Thickness(0, 16, 0, 0);
        var name = Text(LocalFormText.AppName, 34, Ink, FontWeight.Bold, new Thickness(0, 14, 0, 0)); name.HorizontalAlignment = HorizontalAlignment.Center;
        var purpose = Text(LocalFormText.Purpose, 16, Muted, null, new Thickness(0, 8, 0, 24)); purpose.HorizontalAlignment = HorizontalAlignment.Center; purpose.TextAlignment = TextAlignment.Center;
        Children.Add(icon); Children.Add(name); Children.Add(purpose);
        var inner = new StackPanel();
        if (notice is not null) inner.Children.Add(Text(notice, 14, Ink, FontWeight.SemiBold, new Thickness(0, 0, 0, 8)));
        foreach (var way in Ways(stretch: true)) inner.Children.Add(way);   // Apple's rule: its button is black and the first, and the only black one
        if (busy) inner.Children.Add(Progress(attempt is null ? LocalFormText.Checking : SignInText.Waiting));   // 1.73: a spinner during store and network work, beside the pressed button
        if (busy && attempt is { } signing) { var stop = Capsule(LocalFormText.Cancel, Fill, Ink, 12, 14, new Thickness(16, 10)); stop.HorizontalAlignment = HorizontalAlignment.Left; stop.Margin = new Thickness(0, 12, 0, 0); stop.Click += (_, _) => signing.Cancel(); inner.Children.Add(stop); }
        if (failure is not null) inner.Children.Add(Banner(failure));   // 1.73: the error stays in the card, under the buttons
        if (lookupFailed && !busy) inner.Children.Add(Way(StoreAccountText.Refresh, () => ReloadAsync(), Look.Secondary, stretch: true));
        Children.Add(SettingsUi.Card(inner));
        // F10: a device that still holds a sign-in (its period ended, or the parent signed it out) can leave: sign out, or delete the account (5.1.1(v)).
        if (!busy && Local?.KeptSignIn() is not null)
        {
            Children.Add(Button(StoreAccountText.SignOut, () => { Local?.SignOutLocal(); AccountStore.PendingAdd = null; AccountStore.StartRequested = false; Render(); return Task.CompletedTask; }, Look.Secondary));
            RenderDelete();
        }
    }

    private static Control Progress(string words)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10, Margin = new Thickness(0, 12, 0, 0) };
        row.Children.Add(new ProgressBar { IsIndeterminate = true, Width = 72, VerticalAlignment = VerticalAlignment.Center });
        var text = Text(words, 13, Muted); text.VerticalAlignment = VerticalAlignment.Center; row.Children.Add(text);
        return row;
    }

    // Contract 1.68 11.12 (the Owner 2026-12-03): layer 1 = this store's own vendor (Google) beside 「別の端末から参加する」, no sign-in needed to join; layer 2 = Apple and Google, each one makeRequest.
    private IEnumerable<Control> Ways(bool stretch)
    {
        if (!joining)
        {
            yield return Way(LocalFormText.StartHere, ParentAsync, Look.Primary, stretch);   // contract 1.74: the two choices only; the purchase opens Play's own sheet in one tap
            if (product is { } shown && shown.Offers.SelectMany(offer => offer.Phases).FirstOrDefault(phase => phase.PriceMicros == 0) is { } free && StoreAccountText.FreeFirst(free.BillingPeriod) is { } freeLine)
                yield return Text(freeLine, 14, Ink, FontWeight.SemiBold, new Thickness(0, 6, 0, 0));
            else if (product?.Offers.FirstOrDefault()?.Phases.LastOrDefault(phase => phase.PriceMicros > 0) is { } paid)
                yield return Text(StoreAccountText.Buy(paid.FormattedPrice, paid.BillingPeriod), 14, Ink, FontWeight.SemiBold, new Thickness(0, 6, 0, 0));   // F12: no free phase (a returning subscriber): the price and period still show before Play's sheet   // contract 1.75 layer 1: the free-period line sits between button 1 and button 2; one line from the Play offer's own free phase
            yield return Way(LocalFormText.JoinFromOther, () => { joining = true; Render(); return Task.CompletedTask; }, Look.Secondary, stretch);
            yield return Text(AndroidStrings.AccountCard_Footnote, 12, Muted, null, new Thickness(0, 12, 0, 0));   // contract 1.74: two lines at most, then the terms and the privacy policy
            yield return Links();
            yield break;
        }
        yield return Text(LocalFormText.FirstSignIn, 13, Secondary, null, new Thickness(0, 6, 0, 8));   // Apple's rule: its button is black and the first
        yield return Way(SignInText.Apple, () => RequestAsync("apple"), Look.Apple, stretch);
        yield return Way(SignInText.Google, () => RequestAsync("google"), Look.Google, stretch);
        yield return Way(LocalFormText.JoinBack, () => { joining = false; Render(); return Task.CompletedTask; }, Look.Secondary, stretch);
    }

    private static Control Links()
    {
        var links = new List<Control>();
        foreach (var (label, url) in new[] { (AndroidStrings.PhoneSettingsPage_About_Terms, SettingsWindow.TermsUrl), (AndroidStrings.PhoneSettingsPage_PhoneSettingsPage_8, SettingsWindow.PrivacyPolicyUrl), (LinuxStrings.SettingsPages_BillingPage_4, SettingsWindow.SupportUrl) })
        {
            var link = Capsule(label, Brushes.Transparent, Muted, 8, 12, new Thickness(0, 6)); link.FontWeight = FontWeight.Normal; link.Click += (_, _) => ExternalLink.Launch(new Uri(url)); links.Add(link);
        }
        return LinkRow(links);
    }

    private Button Way(string label, Func<Task> click, Look look, bool stretch)
    { var way = Button(label, click, look); if (stretch) { way.HorizontalAlignment = HorizontalAlignment.Stretch; way.HorizontalContentAlignment = HorizontalAlignment.Center; } return way; }

    // The waiting screen: the title, the QR, how long it holds, the Owner's sentence, the way out (Approval Box 0.2.2's qr-screen; BellTeam has no 「この端末を親にする」).
    // The join code of a real request is the library's bound code (lbc1), made on the press (it signs in); request.Code is null on a keyed request.
    private static Func<CancellationToken, Task<string>> Bound(LocalRequest open) => cancel => open.BoundCodeAsync(MainActivity.Current).WaitAsync(cancel);

    private Control QrScreen(string qr, Func<CancellationToken, Task<string>> boundCode)
    {
        var column = new StackPanel { Spacing = 6, Margin = new Thickness(0, 24, 0, 0) };
        column.Children.Add(Text(LocalFormText.WaitingTitle, 20, Ink, FontWeight.Bold));
        var code = new QrView(qr, 260) { HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 6, 0, 6) }; Avalonia.Automation.AutomationProperties.SetName(code, LocalFormText.QrLabel);
        column.Children.Add(code);
        var waiting = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 4, 0, 0) };
        waiting.Children.Add(Glyph(SettingsIcons.Waiting, 16, Muted)); var wt = Text(LocalFormText.ValidUntil(request is null ? DateTimeOffset.Now.AddMinutes(BellTeam.Core.LocalForm.ListenMinutes) : expiry), 13, Muted); wt.VerticalAlignment = VerticalAlignment.Center; waiting.Children.Add(wt);
        column.Children.Add(waiting);
        column.Children.Add(Text(LocalFormText.Qr, 14, Ink, null, new Thickness(0, 6, 0, 0)));
        column.Children.Add(ApprovalsWindow.BoundJoinCode(boundCode, LocalFormText.CodeHint));
        if (Local is { } taking) column.Children.Add(BellTeam.Linux.ReturnLinkBox.Create(async text => { try { return (await taking.TakeAsync(text)).Refused; } catch (LoginBillingException error) { return error.Code; } }));
        var stop = Capsule(LocalFormText.Cancel, Fill, Ink, 12, 14, new Thickness(16, 10)); stop.HorizontalAlignment = HorizontalAlignment.Left; stop.Margin = new Thickness(0, 12, 0, 0); stop.Click += (_, _) => attempt?.Cancel();
        column.Children.Add(stop);
        return column;
    }

    private void RenderBody()
    {
        // Rapi's table (docs/apple-qr-approval-wording): the card title and the status line are the table's; the badge stays as on the Windows card (not in the table).
        var status = StoreAccount.Status(Entitled);
        var head = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto") };
        var tile = Tile(BellTeam.Linux.SettingsPage.Billing, 36); var title = Text(LocalFormText.CardTitle, 17, Ink, FontWeight.Bold, new Thickness(12, 0, 8, 0)); title.VerticalAlignment = VerticalAlignment.Center;
        var badge = Badge(status.Badge, status.Tone); Grid.SetColumn(title, 1); Grid.SetColumn(badge, 2); head.Children.Add(tile); head.Children.Add(title); head.Children.Add(badge);
        KeepTitleWordsWhole(head, tile, title, badge);
        Children.Add(head);
        if (Local is null) { Children.Add(Text(StoreAccountText.NotConfigured, 14, Muted, null, new Thickness(0, 10, 0, 0))); RenderDelete(); return; }
        Children.Add(Text(owned ? LocalFormText.Status(null) : paid is { } now ? LocalFormText.Status(now.Until) : LocalFormText.StatusUnpaid, 14, Secondary, null, new Thickness(0, 10, 0, 0)));   // an own Play purchase: its end is Play's, not read here
        if (notice is not null && request is null) Children.Add(Text(notice, 14, Ink, FontWeight.SemiBold, new Thickness(0, 6, 0, 0)));

        // F8: the Play purchase alone does not make a parent; after a hand-over the old phone still holds it and the server refuses its approvals.
        var parent = roleCard is null || roleCard.Role == "parent";
        if (owned) { if (parent || approve is not null) { approve ??= new ApprovePanel(token); approve.Closed = !parent; Children.Add(approve); } Children.Add(providerChoice); Children.Add(Button(AndroidStrings.AccountCard_Manage, () => { ExternalLink.Launch(new Uri("https://play.google.com/store/account/subscriptions?package=dev.kitepon.bellbot")); return Task.CompletedTask; }, Look.Secondary)); }   // one panel for the card's life: a rebuilt one lost the asking question and the result line
        else if (request is { } open) Children.Add(QrBlock(open.Qr, Bound(open)));
        else if (paid is not null) Children.Add(Button(StoreAccountText.SignOut, () => { Local?.SignOutLocal(); AccountStore.PendingAdd = null; AccountStore.StartRequested = false; paid = null; EntitledChanged?.Invoke(); Render(); return Task.CompletedTask; }, Look.Secondary));
        else
        {
            Children.Add(Text(LocalFormText.Title, 16, Ink, FontWeight.Bold, new Thickness(0, 14, 0, 0)));
            Children.Add(Text(LocalFormText.Lead, 13, Muted, null, new Thickness(0, 6, 0, 0)));
            foreach (var way in Ways(stretch: false)) Children.Add(way);
        }
        // Apple's sign-in runs in a browser tab that gives no signal when the person closes it: the library waits for the return, so this is the way out.
        if (busy && request is null) Children.Add(Progress(attempt is null ? LocalFormText.Checking : SignInText.Waiting));
        if (busy && request is null && attempt is { } signing) { Children.Add(Text(StoreAccountText.SigningInWeb, 13, Muted, null, new Thickness(0, 12, 0, 0))); var stop = Capsule(LocalFormText.Cancel, Fill, Ink, 12, 14, new Thickness(16, 10)); stop.HorizontalAlignment = HorizontalAlignment.Left; stop.Margin = new Thickness(0, 12, 0, 0); stop.Click += (_, _) => signing.Cancel(); Children.Add(stop); }
        if (!owned && request is null) Children.Add(Button(StoreAccountText.Refresh, async () => { await ReloadAsync(); if (failure is null) { notice = Entitled ? AndroidStrings.AccountCard_RecheckedYes : AndroidStrings.AccountCard_RecheckedNo; Render(); } }, Look.Secondary));
        if (failure is not null) Children.Add(Banner(failure));   // 1.73: the error sits under the pressed button, above the account-deletion item
        if (!owned) Children.Add(providerChoice);   // the role card's replacement-code answer asks here too
        RenderDelete();
    }

    // The QR of one request: the paying phone reads it; this phone waits (10 minutes) and has one way out.
    private Control QrBlock(string qr, Func<CancellationToken, Task<string>> boundCode)
    {
        var block = new StackPanel { Margin = new Thickness(0, 14, 0, 0), Spacing = 6 };
        block.Children.Add(Text(LocalFormText.Title, 16, Ink, FontWeight.Bold));
        block.Children.Add(Text(LocalFormText.Lead, 13, Muted));
        var code = new QrView(qr, 260) { HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 6, 0, 6) }; Avalonia.Automation.AutomationProperties.SetName(code, LocalFormText.QrLabel);
        block.Children.Add(code);
        // 1.49 (11.12): the library's own sentence, word for word, directly under the QR on every client.
        var guidance = Text(LocalFormText.Qr, 14, Ink); guidance.TextAlignment = TextAlignment.Center; block.Children.Add(guidance);
        block.Children.Add(ApprovalsWindow.BoundJoinCode(boundCode, LocalFormText.CodeHint));
        var waiting = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Margin = new Thickness(0, 4, 0, 0) };
        waiting.Children.Add(Glyph(SettingsIcons.Waiting, 16, Muted)); var wt = Text(LocalFormText.WaitingUntil(expiry), 13, Muted); wt.VerticalAlignment = VerticalAlignment.Center; waiting.Children.Add(wt);
        block.Children.Add(waiting);
        if (Local is { } taking) block.Children.Add(BellTeam.Linux.ReturnLinkBox.Create(async text => { try { return (await taking.TakeAsync(text)).Refused; } catch (LoginBillingException error) { return error.Code; } }));
        var stop = Capsule(LocalFormText.Cancel, Fill, Ink, 12, 14, new Thickness(16, 10));
        stop.HorizontalAlignment = HorizontalAlignment.Left; stop.Margin = new Thickness(0, 12, 0, 0); stop.Click += (_, _) => attempt?.Cancel();
        block.Children.Add(stop);
        return new Border { Child = block, Background = SettingsUi.Canvas, CornerRadius = new CornerRadius(16), Padding = new Thickness(16), Margin = new Thickness(0, 12, 0, 0) };
    }

    // 「アカウントを削除」: the last item, under a divider (Rapi's Mac reference); only the subscription sentences name this platform's store.
    private static string Subscription  => AndroidStrings.AccountCard_Subscription_1;
        private static string Cancel  => AndroidStrings.AccountCard_Cancel_1;
    private void RenderDelete()
    {
        if (AccountDeletion.Run is null) return;
        Children.Add(new Border { Height = 1, Background = Hairline, Margin = new Thickness(0, 16, 0, 4) });
        if (!confirmingDelete) { Children.Add(Button(AccountDeletionText.Button, () => { confirmingDelete = true; Render(); return Task.CompletedTask; }, Look.Danger)); return; }
        Children.Add(Text(AccountDeletionText.ConfirmTitle, 15, Ink, FontWeight.SemiBold, new Thickness(0, 8, 0, 0)));
        Children.Add(Text(AccountDeletionText.ConfirmBody(Subscription), 13, Muted, null, new Thickness(0, 6, 0, 0)));
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        row.Children.Add(Button(AccountDeletionText.ConfirmYes, DeleteAsync, Look.DangerFilled));
        row.Children.Add(Button(AccountDeletionText.ConfirmNo, () => { confirmingDelete = false; Render(); return Task.CompletedTask; }, Look.Secondary));
        Children.Add(row);
    }

    private async Task DeleteAsync()
    {
        confirmingDelete = false; busy = true; failure = null; Render();
        try { await AccountDeletion.Run!(); }
        catch (Exception error) { failure = error.Message; }
        busy = false;
        if (!token.IsCancellationRequested) Render();
    }

    public static string DoneText => AccountDeletionText.ResultBody(Cancel);

    private enum Look { Primary, Secondary, Danger, DangerFilled, Apple, Google }

    private Button Button(string label, Func<Task> click, Look look)
    {
        var (background, foreground) = look switch
        {
            Look.Primary => ((IBrush)BellTheme.ProminentFill, (IBrush)Brushes.White),
            Look.DangerFilled => (Red, Brushes.White),
            Look.Danger => (Fill, Red),
            Look.Apple => (Brushes.Black, Brushes.White),
            Look.Google => (Brushes.White, Ink),
            _ => (Fill, Ink),
        };
        var button = Capsule(label, background, foreground, 12, 14, new Thickness(16, 10));
        button.FontWeight = look == Look.Secondary ? FontWeight.Normal : FontWeight.SemiBold; button.HorizontalAlignment = HorizontalAlignment.Left; button.Margin = new Thickness(0, 12, 0, 0); button.IsEnabled = !busy;
        if (look == Look.Google) { button.BorderBrush = Hairline; button.BorderThickness = new Thickness(1); }
        button.Click += async (_, _) => await click();
        return button;
    }
}
