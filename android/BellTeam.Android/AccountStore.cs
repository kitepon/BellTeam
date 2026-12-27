using System.Net.Http.Headers;
using System.Text.Json;
using BellTeam.Core;
using BellTeam.Linux;
using Kitepon.LoginBilling;
using LbLocalForm = Kitepon.LoginBilling.LocalForm;   // BellTeam.Core also has a LocalForm (the period rule)

namespace BellTeam.Android;

// a540 (login-billing contract 1.36 section 10, the local form): this phone is both the device that wants in (it shows a QR) and the phone that holds the purchase (it checks its own Play purchase and answers another
// device's QR). No server of any kind takes part in sign-in or payment. serverClientId is the Web client of Google project bellteam-515414 (not a secret); the store rules and the audiences are LocalFormIds. null while the Play key is missing.
public static class AccountStore
{
    public const string ServerClientId = "316260984663-ktbg3e8931u0jv94c2fhccrig8ppau78.apps.googleusercontent.com";
    private static LbLocalForm? local;
    // Google Play's reviewer (Tronie 2026-11-28; Sakura's shared test account) uses the app with no purchase: its hash (lowercase hex SHA-256 of "google:<subject>", read once from LocalSignIn.Account) is listed in the store build only; debug builds list none.
#if DEBUG
    private static readonly string[] ReviewFreeAccounts = [];
#else
    private static readonly string[] ReviewFreeAccounts = ["7067e9e338648705b50c71464aee2f21884049bddf96b308d6101982abe55d7a"];
#endif
    internal static string? Product(string key) { using var product = JsonDocument.Parse(EmbeddedAsset.Text("product.json")); return product.RootElement.TryGetProperty(key, out var value) ? value.GetString() : null; }
    public static LbLocalForm? Local => local ??= !LocalFormIds.AndroidReady ? null : new LbLocalForm(MainActivity.Current, ServerClientId,
        Config(), RoleStorage, AppleReturnLine, new LocalKeyholes(LocalFormIds.AppleBundleId));   // 1.73 (11.2): the same store as the device-roles key, so the first sign-in (a QR answer) binds that unbound key in place

    private static LocalConfig Config() => new([.. LocalFormIds.GoogleClientIds, LocalFormIds.AppleBundleId, LocalFormIds.AppleServicesId],
        Apple: new LocalAppleRules([LocalFormIds.AppleBundleId], [LocalFormIds.ProductId], LocalFormIds.AppleAcceptsSandbox),
        Play: new LocalPlayRules(LocalFormIds.PlayPackage, [LocalFormIds.ProductId], LocalFormIds.PlayPublicKey), FreeAccounts: ReviewFreeAccounts,
        AppleWeb: new LocalAppleWeb(LocalFormIds.AppleServicesId, LocalFormIds.AppleReturnUrl), AppId: LocalFormIds.AppleBundleId);

    // Contract 1.73 (11.2): the parent's device key is made (or the kept one reused) with no Apple or Google sign-in, in the device-roles store; the first sign-in (Settings, answering a QR) binds it in place.
    // The base URL is never called here (a local key operation); the role card builds its own Keyholes with the server origin over the same store.
    internal static void EnsureParentKey() => new Keyholes(MainActivity.Current, "https://login-billing.kitepon.dev/unused", LocalFormIds.AppleBundleId, RoleStorage).EnsureUnboundKey();
    private const string RoleStorage = "bellteam_device_roles";
    // Contract 1.75 11.12: the parent's signed add taken on layer 2 (before any server is known) waits here until the role card reaches the body's keyholes (keys/accept) and sends it.
    // Kept in the app's private files so a process death before the first body connection does not lose it; the next authenticated connection (PhoneShell.EnterAsync) sends it.
    private static string PendingAddPath => Path.Combine(global::Android.App.Application.Context.FilesDir!.AbsolutePath, "pending-add.json");
    internal static KeyholeAdd? PendingAdd
    {
        get
        {
            if (!File.Exists(PendingAddPath)) return null;
            try { var add = JsonDocument.Parse(File.ReadAllText(PendingAddPath)).RootElement; return new KeyholeAdd(add.GetProperty("key").GetString()!, add.GetProperty("role").GetString()!, add.GetProperty("issued").GetInt64(), add.GetProperty("signer").GetString()!, add.GetProperty("s").GetString()!); }
            catch (Exception error) when (error is JsonException or KeyNotFoundException or InvalidOperationException) { File.Delete(PendingAddPath); return null; }   // a file this app wrote and cannot read back is no add
        }
        set { if (value is null) File.Delete(PendingAddPath); else File.WriteAllText(PendingAddPath, JsonSerializer.Serialize(new { key = value.Key, role = value.Role, issued = value.Issued, signer = value.Signer, s = value.S })); }
    }
    // The answer that killed the last kept add; the first screen says it once (TakeRejectedAdd). A registration that reads fine drops it.
    private static string? rejectedAdd;
    internal static string? TakeRejectedAdd() { var code = rejectedAdd; rejectedAdd = null; return code; }
    // Contract 1.76 11.12: the person's own parent start (AccountCard's parent button) taken before any server; the first authenticated connection runs it. A read starts no entry without it.
    private static string StartRequestedPath => Path.Combine(global::Android.App.Application.Context.FilesDir!.AbsolutePath, "start-parent");
    internal static bool StartRequested
    {
        get => File.Exists(StartRequestedPath);
        set { if (value) File.WriteAllText(StartRequestedPath, ""); else File.Delete(StartRequestedPath); }
    }
    // The server no longer knows this device and it holds no purchase of its own: the first screen returns (PhoneShell).
    internal static Action? Revoked;
    internal static LoginBillingException Refusal(string code) => new(code, 0, null, null);

    internal static DeviceRoleCard CreateRoleCard(Uri origin, AccessSession access, ISessionTokenStore tokens, CancellationToken token) => new(() => RoleOperations(origin, access, tokens, token), error => error is LoginBillingException billing
        ? BellTeam.Core.LocalFormText.Failure(billing.Code, billing.Status)
        : DeviceRoleCard.Unexpected, token);

    // Contract 1.75 11.12: on every authenticated body connection (PhoneShell.EnterAsync) the kept add is sent and a waiting parent start runs (both are what Read does), so no visit to Settings is needed.
    internal static Task SyncRoleAsync(Uri origin, AccessSession access, ISessionTokenStore tokens, CancellationToken token) => RoleOperations(origin, access, tokens, token) is { } operations ? operations.Read() : Task.CompletedTask;

    private static DeviceRoleOperations? RoleOperations(Uri origin, AccessSession access, ISessionTokenStore tokens, CancellationToken token)
    {
        // login-billing 0.31.13 (contract 1.76 11.8): the keyholes take https and plain http on loopback and private-LAN hosts; any other http origin is refused by the library as bad_request (F8).
        const string storage = RoleStorage;
        var activity = MainActivity.Current;
        var keys = new Keyholes(activity, new Uri(origin, "/api/device-roles").AbsoluteUri, LocalFormIds.AppleBundleId, storage, access.Cookies,
            authorization: _ => tokens.Load(origin) is { Length: > 0 } bearer ? new AuthenticationHeaderValue("Bearer", bearer) : null);
        if (keys.PublicKey() is null) return null;
        async Task FlushPendingAddAsync()
        {
            if (PendingAdd is not { } add) return;
            try { await keys.SendAddAsync(add).WaitAsync(token); }
            catch (LoginBillingException error) when (BellTeam.Core.LocalFormText.AddIsDead(error.Code)) { rejectedAdd = error.Code; }
            PendingAdd = null; StartRequested = false;
        }
        var form = new LbLocalForm(activity, ServerClientId, Config(), storage, AppleReturnLine, new LocalKeyholes(LocalFormIds.AppleBundleId));
        async Task<bool> OwnsAsync() => (await form.OwnPurchasesAsync()).Any(purchase => purchase.Products.Contains(LocalFormIds.ProductId));
        async Task<string> MeAsync() => (await keys.MeAsync().WaitAsync(token)).Role;
        async Task StartEntryAsync()
        {
            try { await keys.StartAsync().WaitAsync(token); }
            catch (LoginBillingException error) when (error.Code == "already_in_entry") { }   // the connection's sync and the role card ran the same start
            StartRequested = false;
        }
        async Task LostAsync()
        {
            form.SignOutLocal();   // the accepted reply ends with the registration (once: the next read finds none)
            if (await OwnsAsync()) rejectedAdd = null; else Revoked?.Invoke();
        }
        Func<string, Action<HandOverView>, CancellationToken, Task<string>> Ask(bool handOver) => async (provider, show, attempt) =>
        {
            var request = await form.MakeRequestAsync(activity, provider, handOver, parentAppId: "dev.kitepon.bellbot").WaitAsync(attempt);
            var taker = JoinLink.Taker(link => form.TakeAsync(link)); JoinLink.Takers.Add(taker);
            try
            {
                show(new HandOverView(request.Qr, cancel => request.BoundCodeAsync(activity).WaitAsync(cancel), async pasted => { try { return (await form.TakeAsync(pasted)).Refused; } catch (LoginBillingException error) { return error.Code; } }));
                var outcome = await request.AwaitOutcomeAsync().WaitAsync(attempt);   // a pasted return link ends the request the same way (the taker above), so one path sends the add
                if (outcome is not { Joined: true, Add: { } add }) throw Refusal(outcome.Refused ?? "add_missing");
                await keys.SendAddAsync(add).WaitAsync(attempt);
                StartRequested = false;
            }
            finally { JoinLink.Takers.Remove(taker); request.Dispose(); }
            return await MeAsync();
        };
        return new DeviceRoleOperations(
            async () =>
            {
                await FlushPendingAddAsync();
                return await DeviceRoleCard.ReadEntryAsync(MeAsync, error => error is LoginBillingException { Code: "not_signed_in" }, async () => StartRequested && await OwnsAsync(), StartEntryAsync, LostAsync, () => { StartRequested = false; rejectedAdd = null; }, () => PendingAdd is null ? form.PaidUntil() : null);
            },
            async provider =>
            {
                try { return (await form.RecoverParentAsync(activity, provider, keys).WaitAsync(token)).Role; }
                catch (LoginBillingException error) when (error.Code == "signin_required")   // the first sign-in happens on demand, here
                { await form.SignInLocalAsync(activity, provider).WaitAsync(token); return (await form.RecoverParentAsync(activity, provider, keys).WaitAsync(token)).Role; }
            },
            // A phone holding the Play purchase approves in the account card (ApprovePanel); the paste box here is for a parent without one, so only one shows (F8).
            OwnsPurchase ? null : async (code, confirm) =>
            {
                try { return await form.AnswerReplacementCodeAsync(activity, code, confirm).WaitAsync(token); }
                catch (LoginBillingException error) when (error.Code == "signin_required")
                { await form.SignInLocalAsync(activity, (form.KeptSignIn()?.Provider ?? await ProviderChoice.AskAsync())).WaitAsync(token); return await form.AnswerReplacementCodeAsync(activity, code, confirm).WaitAsync(token); }   // the provider this phone signed in with; none kept = the person chooses Apple or Google in the settings card (ProviderChoice, contract 1.75 11.12)
            },
            // Contract 1.75 11.12: a child (or an unregistered device) asks the working old parent to hand the parent role over: one makeRequest(provider, handOver: true), the QR and the join code for the old parent, then the wait for its answer.
            Ask(true),
            SignOutOthers: () => keys.SignOutOthersAsync().WaitAsync(token),
            // Unregistered with the Play purchase: the account card hides its ways then, so the role card offers the start and the child join.
            Start: OwnsPurchase ? async () => { await StartEntryAsync(); return await MeAsync(); } : null,
            Join: OwnsPurchase ? Ask(false) : null);   // keys/others: only a parent; the server answers how many other keyholes it removed
    }
    // One line per Apple return (the library builds it: time, fields, Apple's error code; never a token, code or subject) goes to the app's own log file in its private files folder, and nowhere else.
    internal static string AppleReturnLogPath => Path.Combine(global::Android.App.Application.Context.FilesDir!.AbsolutePath, "apple-return.log");
    private static void AppleReturnLine(string line) => AppleReturnLog.Append(AppleReturnLogPath, line);

    // Raised on every foreground: the account card reads the kept period and Play's purchases again.
    // What AI use asks at every use (Workspace.Paid): the kept period, or this phone's own Play purchase as last read (launch, foreground, account card).
    internal static bool OwnsPurchase;
    internal static bool Paid()
    {
        if (Local is not { } form) return true;
        try { return OwnsPurchase || form.PaidUntil() is not null; }
        catch (Kitepon.LoginBilling.LoginBillingException) { return false; }
    }
    public static event Action? Foreground;
    public static void NoteForeground() => Foreground?.Invoke();
}

// Approval Box's origin (child-join.md; the form of the child join is AndroidChildJoinForm): product.json's address. A debug build's file files/approval-box-device may hold an auth URL: a lab run against approval-box's local dev server
// (http://127.0.0.1:8788/auth/v1 through adb reverse); no file or an empty one = product.json's address. A release build ignores the file's content: it is only the switch.
public static class ApprovalBoxAccount
{
#if DEBUG
    internal static string? LabUrl => File.Exists(Switch) && File.ReadAllText(Switch).Trim() is { Length: > 0 } lab ? lab : null;
#else
    internal static string? LabUrl => null;
#endif
    internal static string? AuthUrl => LabUrl ?? AccountStore.Product("approvalBoxAuthUrl");
    internal static string Switch => Path.Combine(global::Android.App.Application.Context.FilesDir!.AbsolutePath, "approval-box-device");
}
