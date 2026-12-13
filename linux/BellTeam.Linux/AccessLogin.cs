using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Org.BouncyCastle.Crypto.Engines;
using Org.BouncyCastle.Crypto.Generators;
using Org.BouncyCastle.Crypto.Macs;
using Org.BouncyCastle.Crypto.Parameters;
using BellTeam.Core;

namespace BellTeam.Linux;

// F11: Cloudflare Access browser sign-in on Linux, the standard cloudflared flow (cloudflared token/transfer.go): the system browser opens <app>/cdn-cgi/access/cli with an ephemeral X25519 public key; this app polls
// https://login.cloudflareaccess.org/transfer/<key> and opens the answer (NaCl box: X25519 + XSalsa20-Poly1305, nonce in front) with its private key. The answer is JSON { app_token, org_token }; app_token is the CF_Authorization cookie.
// No loopback listener and no embedded browser: Cloudflare has neither in this flow.
internal static class CloudflareTransfer
{
    internal const string StoreUrl = "https://login.cloudflareaccess.org/";
    private const int PollAttempts = 10;   // cloudflared's own count; each poll is a 60 s long poll

    // The Access application's AUD tag: the unauthenticated edge answers a redirect to the team's login whose kid query value is the AUD (cloudflared's GetAppInfo reads a signed metadata JWT instead).
    // shortcut: kid is not signature-checked, so a hostile server could name a wrong AUD and only make the login fail; upgrade to the metadata JWT when Cloudflare documents it for third parties.
    internal static async Task<string> DiscoverAudAsync(Uri origin, HttpMessageHandler? transport, CancellationToken token)
    {
        using var client = new HttpClient(transport ?? new HttpClientHandler { AllowAutoRedirect = false }, disposeHandler: transport is null) { Timeout = TimeSpan.FromSeconds(10) };
        using var response = await client.SendAsync(new HttpRequestMessage(HttpMethod.Head, origin), token);
        if (response.Headers.Location is { } location && System.Web.HttpUtility.ParseQueryString(location.IsAbsoluteUri ? location.Query : "?" + location.OriginalString.Split('?', 2).ElementAtOrDefault(1))["kid"] is { Length: > 0 } aud) return aud;
        throw new BellApiException(LinuxStrings.AccessLogin_NoApplication);
    }

    internal static Uri LoginUrl(Uri origin, string aud, string publicKey)
    {
        var query = System.Web.HttpUtility.ParseQueryString("");
        query["token"] = publicKey; query["aud"] = aud;
        var redirect = new UriBuilder(origin) { Query = query.ToString() }.Uri;   // the token is a query parameter on the redirect_url and on the main URL
        query["redirect_url"] = redirect.AbsoluteUri; query["send_org_token"] = "true"; query["edge_token_transfer"] = "true"; query["close_interstitial"] = "true";
        return new UriBuilder(origin) { Path = "/cdn-cgi/access/cli", Query = query.ToString() }.Uri;
    }

    internal static async Task<string> LoginAsync(Uri origin, Func<Uri, Task> openBrowser, CancellationToken token, HttpMessageHandler? transport = null)
    {
        if (origin.Scheme != Uri.UriSchemeHttps) throw new BellApiException(LinuxStrings.AccessLogin_HttpsOnly);
        var aud = await DiscoverAudAsync(origin, transport, token);
        var secret = new byte[32]; RandomNumberGenerator.Fill(secret);   // ephemeral: the public key is the capability that fetches the answer, so it is never reused or stored
        var publicKey = Convert.ToBase64String(new X25519PrivateKeyParameters(secret).GeneratePublicKey().GetEncoded()).Replace('+', '-').Replace('/', '_');   // Go's base64.URLEncoding: padded
        await openBrowser(LoginUrl(origin, aud, publicKey));
        using var client = new HttpClient(transport ?? new HttpClientHandler(), disposeHandler: transport is null) { Timeout = TimeSpan.FromSeconds(60) };
        for (var attempt = 0; attempt < PollAttempts; attempt++)
        {
            token.ThrowIfCancellationRequested();
            using var response = await client.GetAsync(StoreUrl + "transfer/" + publicKey, token);
            if ((int)response.StatusCode >= 500) throw new BellApiException(LinuxStrings.AccessLogin_Failed);
            if (response.StatusCode != HttpStatusCode.OK) continue;   // the answer does not exist until the person finishes in the browser
            var body = (await response.Content.ReadAsStringAsync(token)).Trim();
            if (body.Length == 0) continue;
            var server = response.Headers.TryGetValues("service-public-key", out var keys) ? keys.First() : "";
            return AppToken(NaClBox.Open(Convert.FromBase64String(body), Convert.FromBase64String(server.Replace('-', '+').Replace('_', '/')), secret));
        }
        throw new BellApiException(LinuxStrings.AccessLogin_Failed);
    }

    internal static string AppToken(byte[] json) => JsonDocument.Parse(json).RootElement.TryGetProperty("app_token", out var token) && token.GetString() is { Length: > 0 } value ? value : throw new BellApiException(LinuxStrings.AccessLogin_Failed);
}

// NaCl crypto_box_open (X25519, HSalsa20 key, XSalsa20-Poly1305), the one primitive .NET does not ship. Checked against tweetnacl's output in the tests.
internal static class NaClBox
{
    internal static byte[] Open(byte[] message, byte[] senderPublic, byte[] recipientSecret)
    {
        if (message.Length < 24 + 16) throw new BellApiException(LinuxStrings.AccessLogin_Failed);
        var shared = new byte[32]; new X25519PrivateKeyParameters(recipientSecret).GenerateSecret(new X25519PublicKeyParameters(senderPublic), shared, 0);
        var key = HSalsa20(shared, new byte[16]);
        var nonce = message[..24]; var tag = message[24..40]; var cipher = message[40..];
        var stream = new XSalsa20Engine(); stream.Init(false, new Org.BouncyCastle.Crypto.Parameters.ParametersWithIV(new KeyParameter(key), nonce));
        var first = new byte[32]; stream.ProcessBytes(new byte[32], 0, 32, first, 0);   // the first 32 keystream bytes are the Poly1305 key; the message starts after them
        Poly1305KeyGenerator.Clamp(first);
        var mac = new Poly1305(); mac.Init(new KeyParameter(first)); mac.BlockUpdate(cipher, 0, cipher.Length);
        var expected = new byte[16]; mac.DoFinal(expected, 0);
        if (!CryptographicOperations.FixedTimeEquals(expected, tag)) throw new BellApiException(LinuxStrings.AccessLogin_Failed);
        var plain = new byte[cipher.Length]; stream.ProcessBytes(cipher, 0, cipher.Length, plain, 0);
        return plain;
    }

    private static uint Rotl(uint value, int bits) => (value << bits) | (value >> (32 - bits));
    private static byte[] HSalsa20(byte[] key, byte[] input)
    {
        var x = new uint[16];
        x[0] = 0x61707865; x[5] = 0x3320646e; x[10] = 0x79622d32; x[15] = 0x6b206574;
        for (var i = 0; i < 4; i++) { x[1 + i] = BitConverter.ToUInt32(key, 4 * i); x[11 + i] = BitConverter.ToUInt32(key, 16 + 4 * i); x[6 + i] = BitConverter.ToUInt32(input, 4 * i); }
        for (var round = 0; round < 10; round++)
        {
            x[4] ^= Rotl(x[0] + x[12], 7); x[8] ^= Rotl(x[4] + x[0], 9); x[12] ^= Rotl(x[8] + x[4], 13); x[0] ^= Rotl(x[12] + x[8], 18);
            x[9] ^= Rotl(x[5] + x[1], 7); x[13] ^= Rotl(x[9] + x[5], 9); x[1] ^= Rotl(x[13] + x[9], 13); x[5] ^= Rotl(x[1] + x[13], 18);
            x[14] ^= Rotl(x[10] + x[6], 7); x[2] ^= Rotl(x[14] + x[10], 9); x[6] ^= Rotl(x[2] + x[14], 13); x[10] ^= Rotl(x[6] + x[2], 18);
            x[3] ^= Rotl(x[15] + x[11], 7); x[7] ^= Rotl(x[3] + x[15], 9); x[11] ^= Rotl(x[7] + x[3], 13); x[15] ^= Rotl(x[11] + x[7], 18);
            x[1] ^= Rotl(x[0] + x[3], 7); x[2] ^= Rotl(x[1] + x[0], 9); x[3] ^= Rotl(x[2] + x[1], 13); x[0] ^= Rotl(x[3] + x[2], 18);
            x[6] ^= Rotl(x[5] + x[4], 7); x[7] ^= Rotl(x[6] + x[5], 9); x[4] ^= Rotl(x[7] + x[6], 13); x[5] ^= Rotl(x[4] + x[7], 18);
            x[11] ^= Rotl(x[10] + x[9], 7); x[8] ^= Rotl(x[11] + x[10], 9); x[9] ^= Rotl(x[8] + x[11], 13); x[10] ^= Rotl(x[9] + x[8], 18);
            x[12] ^= Rotl(x[15] + x[14], 7); x[13] ^= Rotl(x[12] + x[15], 9); x[14] ^= Rotl(x[13] + x[12], 13); x[15] ^= Rotl(x[14] + x[13], 18);
        }
        var output = new byte[32];
        foreach (var (word, index) in new[] { 0, 5, 10, 15, 6, 7, 8, 9 }.Select((word, index) => (word, index))) BitConverter.TryWriteBytes(output.AsSpan(4 * index), x[word]);
        return output;
    }
}

// The CF_Authorization of one Access login, kept between launches in a file only the user can read (0600) and sent as the cookie BellApi carries (Core AccessCookies), the Linux twin of Windows' DesktopAccess.
public sealed class DesktopAccessSession(string directory)
{
    public CookieContainer Cookies { get; } = new();
    private string PathFor(Uri origin) => Path.Combine(directory, "access-" + origin.Host + ".token");

    // Runs before every connection (Workspace prepareConnection): a login kept from an earlier launch is picked up again while its own expiry holds.
    public Task PrepareAsync(Uri origin)
    {
        if (origin.Scheme != Uri.UriSchemeHttps) return Task.CompletedTask;
        if (File.Exists(PathFor(origin)) && File.ReadAllText(PathFor(origin)).Trim() is { Length: > 0 } token && Expiry(token) > DateTimeOffset.UtcNow) Put(origin, token);
        return Task.CompletedTask;
    }

    public async Task LoginAsync(Uri origin, Func<Uri, Task> openBrowser, CancellationToken token, HttpMessageHandler? transport = null)   // transport: tests only
    {
        var appToken = await CloudflareTransfer.LoginAsync(origin, openBrowser, token, transport);
        Directory.CreateDirectory(directory);
        File.WriteAllText(PathFor(origin), ""); if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(PathFor(origin), UnixFileMode.UserRead | UnixFileMode.UserWrite);   // 0600 before the token is written
        File.WriteAllText(PathFor(origin), appToken);
        Put(origin, appToken);
    }

    public void SignOut() { AccessCookies.Clear(Cookies); if (Directory.Exists(directory)) foreach (var file in Directory.GetFiles(directory, "access-*.token")) File.Delete(file); }

    private void Put(Uri origin, string token) => AccessCookies.Replace(Cookies, origin, [new Cookie("CF_Authorization", token, "/", origin.Host) { Secure = true, HttpOnly = true, Expires = Expiry(token).UtcDateTime }]);

    // The JWT's own exp; a token that cannot be read counts as ended (the person signs in again).
    internal static DateTimeOffset Expiry(string jwt)
    {
        try
        {
            var payload = jwt.Split('.')[1].Replace('-', '+').Replace('_', '/'); payload = payload.PadRight(payload.Length + (4 - payload.Length % 4) % 4, '=');
            return DateTimeOffset.FromUnixTimeSeconds(JsonDocument.Parse(Convert.FromBase64String(payload)).RootElement.GetProperty("exp").GetInt64());
        }
        catch (Exception error) when (error is IndexOutOfRangeException or FormatException or JsonException or KeyNotFoundException or InvalidOperationException) { return DateTimeOffset.MinValue; }
    }
}
