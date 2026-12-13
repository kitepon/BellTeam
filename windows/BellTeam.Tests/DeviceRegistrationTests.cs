using System.Net;
using System.Net.Http;
using Kitepon.LoginBilling.Desktop;
using BellTeam.App;

namespace BellTeam.Tests;

// F9: a parent's 「ほかの端末をサインアウト」 answers this PC's key with 401 not_signed_in; the PC forgets its pass.
public class DeviceRegistrationTests
{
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
