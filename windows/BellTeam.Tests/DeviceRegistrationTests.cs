using System.Net;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using Kitepon.LoginBilling.Desktop;
using BellTeam.App;

namespace BellTeam.Tests;

// F9: a parent's 「ほかの端末をサインアウト」 answers this PC's key with 401 not_signed_in; the PC forgets its pass.
// These classes write the static account state (DeviceRegistration.RejectedAdd, AccountStore.Local) that AccountView reads and clears: never in parallel.
[Collection("AccountState")]
public class DeviceRegistrationTests
{
    // F5: a refused add (e.g. older than 10 minutes) must not be resent forever nor hide the revocation check.
    [Theory]
    [InlineData(HttpStatusCode.OK, false)]
    [InlineData(HttpStatusCode.Unauthorized, true)]
    public async Task ARefusedAddIsDroppedAndKeysMeDecides(HttpStatusCode me, bool revoked)
    {
        var paths = new List<string>();
        var handler = new StubHandler((request, _) =>
        {
            var path = request.RequestUri!.AbsolutePath; paths.Add(path);
            var answer = path.EndsWith("/accept") ? StubHandler.Json("""{"error":"add_used"}""", HttpStatusCode.Conflict)
                : StubHandler.Json(me == HttpStatusCode.OK ? """{"entry":"e","role":"child"}""" : """{"error":"not_signed_in"}""", me);
            answer.RequestMessage = request; // the library refuses an answer that does not say which request it is
            return Task.FromResult(answer);
        });
        var keys = new DeviceKeys(new MemoryDeviceKeyStore());
        await keys.ForAccountAsync("google", "sub-1");
        var store = new MemoryPassStore();
        store.Write(new StoredPass("""{"provider":"google","sub":"sub-1","reply":null}""", "local"));
        var free = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes("google:sub-1")));
        var local = new DesktopLocal(LocalFormConfig.Build() with { FreeAccounts = [free] }, store);
        var before = DeviceRegistration.PendingPath;
        DeviceRegistration.PendingPath = Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".json");
        try
        {
            DeviceRegistration.SavePending(new Add(keys.Pub!, "child", 1, keys.Pub!, "s"));
            var client = new KeyholeClient(new Uri("https://bell.example.com/api/device-roles"), DeviceRegistration.AppId, keys, handler);
            Assert.Equal(revoked, await DeviceRegistration.SyncAsync(local, client, CancellationToken.None));
            Assert.False(File.Exists(DeviceRegistration.PendingPath));
            Assert.Equal(["/api/device-roles/keys/accept", "/api/device-roles/keys/me"], paths);
            Assert.Equal(revoked ? "add_used" : null, DeviceRegistration.RejectedAdd);
            Assert.Equal(revoked, local.KeptSignIn() is null);
        }
        finally { DeviceRegistration.PendingPath = before; DeviceRegistration.RejectedAdd = null; }
    }

    private sealed class Fake(HttpStatusCode status, string body) : HttpMessageHandler
    {
        public readonly List<string> Paths = [];
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        { Paths.Add(request.Method + " " + request.RequestUri!.AbsolutePath); return Task.FromResult(new HttpResponseMessage(status) { Content = Json(body), RequestMessage = request }); }
    }

    private static StringContent Json(string body) { var content = new StringContent(body); content.Headers.ContentType = new("application/json"); return content; }

    [Fact]
    public async Task ARevokedKeyAnswers401AndTheClientAsksTheDeviceRolesPath()
    {
        var handler = new Fake(HttpStatusCode.Unauthorized, "{\"error\":\"not_signed_in\",\"now\":1765594000000}");
        var keys = new DeviceKeys(new MemoryDeviceKeyStore());
        await keys.ForAccountAsync("google", "sub-1", () => Task.CompletedTask, CancellationToken.None);
        var client = new KeyholeClient(new Uri(new Uri("https://bell.example.com/"), "api/device-roles"), DeviceRegistration.AppId, keys, handler);
        var error = await Assert.ThrowsAsync<LoginBillingException>(() => client.MeAsync(CancellationToken.None));
        Assert.Equal("not_signed_in", error.Code); Assert.Equal(401, error.Status);
        Assert.StartsWith("POST /api/device-roles/keys/me", Assert.Single(handler.Paths));
    }
}
