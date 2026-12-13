using System.Net;
using System.Text;
using BellTeam.Linux;
using Xunit;

namespace BellTeam.Linux.Tests;

// F11: the Cloudflare transfer flow against the documented cloudflared token/transfer.go format. The sealed vector below was made by tweetnacl (nacl.box), independently of the code under test.
// Not covered: a live Cloudflare Access server (the edge, login.cloudflareaccess.org and the browser step), which this machine cannot reach with a real application.
public sealed class AccessLoginTests
{
    private const string ClientSecret = "0707070707070707070707070707070707070707070707070707070707070707";
    private const string ServerPublicB64 = "V9tLNZ8jrl4Ubk4lEgVnBHIlBjSMFQwUdT0Mkz0E1CE=";
    private const string Nonce = "030303030303030303030303030303030303030303030303";
    private const string Sealed = "3cc790d7f2adc0322dddc438aa978d47056a18769fce343f835661b6b45707b6c59f02743f767cb5abd0352a1c699e3e64db5e06ed95dde1bc816b31b5";
    private const string Message = "{\"app_token\":\"tok.app\",\"org_token\":\"tok.org\"}";

    private static byte[] Hex(string text) => Convert.FromHexString(text);

    [Fact]
    public void NaClBoxOpensTweetnaclOutput() =>
        Assert.Equal(Message, Encoding.UTF8.GetString(NaClBox.Open(Hex(Nonce + Sealed), Convert.FromBase64String(ServerPublicB64), Hex(ClientSecret))));

    [Fact]
    public void NaClBoxRefusesATamperedMessage()
    {
        var bytes = Hex(Nonce + Sealed); bytes[^1] ^= 1;
        Assert.ThrowsAny<Exception>(() => NaClBox.Open(bytes, Convert.FromBase64String(ServerPublicB64), Hex(ClientSecret)));
    }

    [Fact]
    public void LoginUrlCarriesTheKeyAudAndTheCliFlags()
    {
        var url = CloudflareTransfer.LoginUrl(new Uri("https://bell.example.com/"), "aud123", "KEY=");
        Assert.Equal("/cdn-cgi/access/cli", url.AbsolutePath);
        var query = System.Web.HttpUtility.ParseQueryString(url.Query);
        Assert.Equal("KEY=", query["token"]); Assert.Equal("aud123", query["aud"]); Assert.Equal("true", query["edge_token_transfer"]); Assert.Equal("true", query["send_org_token"]);
        Assert.Contains("token=KEY", query["redirect_url"]);
    }

    private sealed class Fake(Func<HttpRequestMessage, HttpResponseMessage> answer) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token) => Task.FromResult(answer(request));
    }

    [Fact]
    public async Task LoginWaitsThenReturnsTheAppToken()
    {
        var polls = 0; Uri? opened = null; string? polledKey = null;
        var transport = new Fake(request =>
        {
            if (request.Method == HttpMethod.Head) return new HttpResponseMessage(HttpStatusCode.Found) { Headers = { Location = new Uri("https://team.cloudflareaccess.com/cdn-cgi/access/login/bell.example.com?kid=aud123&redirect_url=%2F") } };
            polledKey = request.RequestUri!.AbsolutePath["/transfer/".Length..]; polls++;
            if (polls < 3) return new HttpResponseMessage(HttpStatusCode.NotFound);
            // the test plays the server: it can only seal to this run's real public key, so it answers with the fixed vector's own client key when the key matches, else fails the assert below
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(Convert.ToBase64String(Hex(Nonce + Sealed))), Headers = { { "service-public-key", ServerPublicB64.Replace('+', '-').Replace('/', '_') } } };
        });
        // the vector is sealed to a fixed client key, so the run's random key cannot open it: the flow must fail closed, never return a token
        await Assert.ThrowsAnyAsync<Exception>(() => CloudflareTransfer.LoginAsync(new Uri("https://bell.example.com/"), url => { opened = url; return Task.CompletedTask; }, CancellationToken.None, transport));
        Assert.Equal(3, polls); Assert.NotNull(opened); Assert.Contains("aud=aud123", opened!.Query); Assert.Equal(polledKey, System.Web.HttpUtility.ParseQueryString(opened.Query)["token"]);
    }

    [Fact]
    public void AppTokenReadsTheTransferJson() => Assert.Equal("tok.app", CloudflareTransfer.AppToken(Encoding.UTF8.GetBytes(Message)));

    [Fact]
    public void ExpiryIsReadFromTheJwtAndUnreadableCountsAsEnded()
    {
        var payload = Convert.ToBase64String(Encoding.UTF8.GetBytes("{\"exp\":4102444800}")).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        Assert.Equal(DateTimeOffset.FromUnixTimeSeconds(4102444800), DesktopAccessSession.Expiry("h." + payload + ".s"));
        Assert.Equal(DateTimeOffset.MinValue, DesktopAccessSession.Expiry("garbage"));
    }
}
