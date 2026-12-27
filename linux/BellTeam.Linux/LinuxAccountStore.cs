using BellTeam.Core;
using System.Text.Json;
using Kitepon.LoginBilling.Desktop;

namespace BellTeam.Linux;

// The one DesktopLocal of the app (a540, login-billing contract 1.36: the local form). No server of any kind takes part in sign-in or payment: this device shows a QR, a paying phone on the same network (LAN) answers it directly,
// and the app checks the store's own proof itself. The record (provider, subject, the accepted reply) is a file only the user can read. null while LocalFormIds lacks Pinocchio's or Cielo's value: the card then says so.
internal static class LinuxAccountStore
{
    private static DesktopLocal? local;
    public static DesktopLocal? Local
    {
        get => local ??= !LocalFormIds.DesktopReady ? null : new DesktopLocal(
            Config(), LocalStore.ForApp("BellTeam")) { Log = AppleReturnLine, KeyholeSetup = new LocalKeyholes(LocalFormIds.AppleBundleId, DeviceKeys.ForApp(RoleStorage), LeaveAsync) };
        internal set => local = value;   // a test drops it to rebuild over its own data folder
    }
    private const string RoleStorage = "BellTeam.DeviceRoles";
    private static Uri? connected;   // the body's origin once an authenticated connection is up

    private static LocalConfig Config() => new([.. LocalFormIds.GoogleClientIds, LocalFormIds.AppleBundleId, LocalFormIds.AppleServicesId], LocalFormIds.GoogleDesktopClientId,
            GoogleClientSecret: DesktopSecret, Apple: new AppleRules([LocalFormIds.AppleBundleId], [LocalFormIds.ProductId], Sandbox: LocalFormIds.AppleAcceptsSandbox), Play: new PlayRules(LocalFormIds.PlayPackage, [LocalFormIds.ProductId], LocalFormIds.PlayPublicKey),
            AppleServicesId: LocalFormIds.AppleServicesId, AppleReturnUrl: LocalFormIds.AppleReturnUrl, AppId: LocalFormIds.AppleBundleId);

    // Contract 1.75 11.12 (the Linux twin of Android's PendingAdd): the parent's signed add taken on the first screen (before any server is known) waits in this file until the body's keyholes take it (keys/accept).
    private static string PendingAddPath => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "BellTeam", "pending-add.json");
    internal static void KeepAdd(LocalOutcome outcome) { if (outcome.Add is { } add) { Directory.CreateDirectory(Path.GetDirectoryName(PendingAddPath)!); File.WriteAllText(PendingAddPath, JsonSerializer.Serialize(add)); } }
    internal static void ForgetAdd() { if (File.Exists(PendingAddPath)) File.Delete(PendingAddPath); }   // account deletion: a kept add must not reach the next server
    private static Add? PendingAdd
    {
        get
        {
            if (!File.Exists(PendingAddPath)) return null;
            try { return JsonSerializer.Deserialize<Add>(File.ReadAllText(PendingAddPath)); }
            catch (JsonException) { File.Delete(PendingAddPath); return null; }   // a file this app wrote and cannot read back is no add
        }
    }
    // The answer that killed the last kept add; the first screen says it once (TakeRejectedAdd). A registration that reads fine drops it.
    private static string? rejectedAdd;
    internal static string? TakeRejectedAdd() { var code = rejectedAdd; rejectedAdd = null; return code; }
    private static KeyholeClient? Client(Uri origin) => DeviceKeys.ForApp(RoleStorage) is { Pub: not null } keys ? new KeyholeClient(new Uri(origin, "/api/device-roles"), LocalFormIds.AppleBundleId, keys, null) : null;
    private static Task LeaveAsync() => connected is { } origin && Client(origin) is { } client ? client.LeaveAsync(CancellationToken.None) : Task.CompletedTask;
    // Raised when the server no longer knows this device's key (the parent's 「ほかの端末をサインアウト」): the local proof is gone and the first screen must return.
    internal static event Action? Revoked;
    // On every authenticated body connection (MainWindow.EnterAsync): send the kept add, then read this device's entry. 401 not_signed_in = revoked (Apple's signOutLocal on the same answer).
    internal static async Task SyncAsync(Uri origin, CancellationToken token)
    {
        connected = origin;
        if (Local is not { } local || Client(origin) is not { } client) return;
        if (PendingAdd is { } add)
        {
            try { await client.SendAddAsync(add, token); }
            catch (LoginBillingException error) when (LocalFormText.AddIsDead(error.Code)) { rejectedAdd = error.Code; }
            ForgetAdd();
        }
        await ReadEntryAsync(client, token);
    }
    // A PC starts no entry. The lost registration is dropped once, with its accepted reply: a later read finds none, so reading and export stay open.
    private static Task<string?> ReadEntryAsync(KeyholeClient client, CancellationToken token) => DeviceRoleCard.ReadEntryAsync(
        async () => (await client.MeAsync(token)).Role, error => error is LoginBillingException { Code: "not_signed_in" }, () => Task.FromResult(false), () => Task.CompletedTask,
        () => { Local?.SignOutLocal(); Revoked?.Invoke(); return Task.CompletedTask; }, () => rejectedAdd = null, () => PendingAdd is null ? Local?.PaidUntil() : null);

    internal static DeviceRoleCard CreateRoleCard(Uri origin, CancellationToken token,
        string storage = "BellTeam.DeviceRoles", HttpMessageHandler? transport = null) => new(() =>
    {
        // login-billing 0.31.13 (contract 1.76 11.8): https, or plain http on loopback and private-LAN hosts; the library refuses any other http origin as bad_request (F8).
        var keys = DeviceKeys.ForApp(storage);
        if (keys.Pub is null) return null;
        var client = new KeyholeClient(new Uri(origin, "/api/device-roles"), LocalFormIds.AppleBundleId, keys, transport);
        return new DeviceRoleOperations(
            () => ReadEntryAsync(client, token),
            null,
            null);
    }, error => error is LoginBillingException billing
        ? BellTeam.Core.LocalFormText.Failure(billing.Code, billing.Status)
        : DeviceRoleCard.Unexpected, token);
    // One line per Apple return (the library builds it: time, fields, Apple's error code; never a token, code or subject) goes to the app's own log file in ~/.local/share/BellTeam, and nowhere else.
    internal static string AppleReturnLogPath => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "BellTeam", "apple-return.log");
    private static void AppleReturnLine(string line) => AppleReturnLog.Append(AppleReturnLogPath, line);
    // Injected at build time from the vault (BellTeam.Linux.csproj); null in a build made without it. Never logged.
    internal static string? DesktopSecret => System.Reflection.CustomAttributeExtensions.GetCustomAttributes<System.Reflection.AssemblyMetadataAttribute>(typeof(LinuxAccountStore).Assembly).FirstOrDefault(a => a.Key == "GoogleDesktopClientSecret")?.Value;
    // Raised when the window comes to the front: the card reads the kept period against the clock again (a period that ended asks for a new QR).
    public static event Action? Foreground;
    public static void NoteForeground() => Foreground?.Invoke();
}
