using System.IO;
using System.Net.Http;
using System.Text.Json.Nodes;
using Kitepon.LoginBilling.Desktop;

namespace BellTeam.App;

// F9 (B5): this PC is a child of the parent phone. The library's device key is registered with the connected server (the pending add the parent's reply carried), and a revoked key
// (the parent's "ほかの端末をサインアウト") answers 401 not_signed_in: this PC then forgets its pass and goes back to the first screen. Apple does the same in LocalAccount.currentRole.
internal static class DeviceRegistration
{
    public const string AppId = "dev.kitepon.bellbot";
    private static readonly Lazy<DeviceKeys> keys = new(() => DeviceKeys.ForApp("BellTeam", AccountStore.WriteAppleReturnLine));
    private static KeyholeClient? current;
    // The add waits here until a server accepted it (a first add does not prove a registration).
    internal static string PendingPath { get; set; } = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "BellTeam", "pending-add.json");

    internal static LocalKeyholes Setup() => new(AppId, keys.Value, async () => { if (current is { } client) await client.LeaveAsync(default); });

    internal static void SavePending(Add? add)
    {
        if (add is null) return;
        Directory.CreateDirectory(Path.GetDirectoryName(PendingPath)!);
        File.WriteAllText(PendingPath, add.ToJson().ToJsonString());
    }

    internal static void ClearPending() { try { File.Delete(PendingPath); } catch (IOException) { } }

    // The refusal that dropped the waiting add, for the first screen's sentence (consumed by AccountView).
    internal static string? RejectedAdd { get; set; }

    // After a connection to the server: send the waiting add, else ask whether this key is still registered. True = revoked, signed out on this PC.
    internal static async Task<bool> SyncAsync(DesktopLocal local, KeyholeClient client, CancellationToken token)
    {
        current = client;
        if (local.PaidUntil() is null) return false;
        string? refused = null;
        if (File.Exists(PendingPath))
        {
            try { await client.SendAddAsync(Add.FromJson(JsonNode.Parse(File.ReadAllText(PendingPath))!), token); ClearPending(); return false; }
            // keys/accept refusals no resend changes (login-billing docs/keyholes.md): keys/me decides whether this key is registered anyway.
            catch (LoginBillingException error) when (error.Code is "time_off" or "add_used" or "add_invalid" or "add_not_yours" or "signer_not_parent" or "bad_request") { refused = error.Code; }
        }
        // A refused add is dropped only once keys/me has answered, so a lost answer asks again next time.
        try { await client.MeAsync(token); if (refused is not null) ClearPending(); return false; }
        catch (LoginBillingException error) when (error.Code == "not_signed_in" && error.Status == 0) { return false; }   // no device key: nothing was sent
        catch (LoginBillingException error) when (error.Code == "not_signed_in" && error.Status == 401)
        {
            if (refused is not null) { ClearPending(); RejectedAdd = refused; }
            local.SignOutLocal(); return true;
        }
    }

    // F9 for every caller: a failed read says nothing about the pass (traced, not acted on).
    internal static async Task<bool> SyncQuietlyAsync(string address, System.Net.CookieContainer? cookies)
    {
        try { return await SyncAsync(AccountStore.Local, new Uri(address), new HttpClientHandler { AllowAutoRedirect = false, CookieContainer = cookies ?? new System.Net.CookieContainer() }, CancellationToken.None); }
        catch (Exception error) when (error is HttpRequestException or LoginBillingException or TaskCanceledException or IOException) { System.Diagnostics.Trace.TraceWarning("device registry sync failed: " + error.Message); return false; }
    }

    internal static Task<bool> SyncAsync(DesktopLocal local, Uri origin, HttpMessageHandler handler, CancellationToken token)
        => SyncAsync(local, new KeyholeClient(new Uri(origin, "api/device-roles"), AppId, keys.Value, handler), token);
}
