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

    // After a connection to the server: send the waiting add, else ask whether this key is still registered. True = revoked, signed out on this PC.
    internal static async Task<bool> SyncAsync(DesktopLocal local, KeyholeClient client, CancellationToken token)
    {
        current = client;
        if (local.PaidUntil() is null) return false;
        if (File.Exists(PendingPath))
        {
            await client.SendAddAsync(Add.FromJson(JsonNode.Parse(File.ReadAllText(PendingPath))!), token);
            ClearPending(); return false;
        }
        if (keys.Value.Pub is null) return false;
        try { await client.MeAsync(token); return false; }
        catch (LoginBillingException error) when (error.Code is "key_missing" or "no_key") { return false; }
        catch (LoginBillingException error) when (error.Code == "not_signed_in" && error.Status == 401) { local.SignOutLocal(); return true; }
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
