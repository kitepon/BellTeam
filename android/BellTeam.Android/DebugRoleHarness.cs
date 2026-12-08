#if DEBUG
using System.Net;
using System.Text;
using Avalonia.Controls;
using BellTeam.Core;
using BellTeam.Linux;
using Kitepon.LoginBilling;

namespace BellTeam.Android;

// Debug render seam (adb ... --es bellteam.gate settings | settings-parent): the real DeviceRoleCard in the settings card, reading its role through the real Keyholes (a signed keys/me with this phone's own device key)
// from a local keyhole server on 127.0.0.1. The server holds the role; keys/accept (the signed add) needs a parent's signature and Google/Apple sign-in, which an emulator has none of, so the old parent's answer is the
// harness's: it flips the server's role, and the card's role is then read back through Keyholes again. GET /debug/role?set=parent|child flips it by hand (adb forward).
internal sealed class DebugRoleHarness : IDisposable
{
    private readonly HttpListener listener = new();
    private volatile string role;
    internal Keyholes Keys { get; }
    internal DebugRoleHarness(string startRole)
    {
        role = startRole;
        var port = 18950;
        while (true) { try { listener.Prefixes.Clear(); listener.Prefixes.Add($"http://127.0.0.1:{port}/"); listener.Start(); break; } catch (HttpListenerException) { port++; } }
        _ = Task.Run(Loop);
        Keys = new Keyholes(MainActivity.Current, $"http://127.0.0.1:{port}/api/device-roles", LocalFormIds.AppleBundleId, "bellteam_debug_roles");
        Keys.EnsureUnboundKey();
    }
    internal void SetRole(string value) => role = value;

    private async Task Loop()
    {
        while (listener.IsListening)
        {
            HttpListenerContext context;
            try { context = await listener.GetContextAsync(); } catch { return; }
            var path = context.Request.Url!.AbsolutePath;
            if (context.Request.QueryString["set"] is { } set) role = set;
            var body = Encoding.UTF8.GetBytes(path.EndsWith("/keys/me") ? $"{{\"entry\":\"debug-entry\",\"role\":\"{role}\"}}" : $"{{\"role\":\"{role}\"}}");
            context.Response.ContentType = "application/json"; context.Response.ContentLength64 = body.Length;
            await context.Response.OutputStream.WriteAsync(body); context.Response.Close();
        }
    }

    internal DeviceRoleOperations Operations()
    {
        var sample = new HandOverView("https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbq4:render-only-sample-not-a-real-request", _ => Task.FromResult("https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbc1:render-only-sample-not-a-real-code"), _ => Task.FromResult<string?>(null));
        return new DeviceRoleOperations(
            async () => (await Keys.MeAsync()).Role,
            async _ => { role = "parent"; return (await Keys.MeAsync()).Role; },
            // The old parent: asked with role "parent" (the step-down warning), and the answer moves this phone to a child on the server.
            async (_, confirm) => { if (!await confirm("parent")) return null; role = "child"; return "https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbr1:render-only-sample-return-link"; },
            async (_, show, attempt) => { show(sample); while (role != "parent") await Task.Delay(300, attempt); return (await Keys.MeAsync()).Role; });
    }

    internal Control Card() => SettingsUi.Card(new DeviceRoleCard(Operations, error => error.Message, CancellationToken.None));
    public void Dispose() => listener.Close();
}
#endif
