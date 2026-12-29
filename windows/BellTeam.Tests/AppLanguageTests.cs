using System.IO;
using System.Net;
using System.Text.Json;
using BellTeam.App;

namespace BellTeam.Tests;

[Collection("AppLanguage")]
public sealed class AppLanguageTests
{
    private static string Fresh() { var dir = Path.Combine(Path.GetTempPath(), "bell-lang-" + Guid.NewGuid().ToString("N")); AppLanguage.Directory = dir; return dir; }

    [Fact]
    public void ChoicesAreExactlyTheSharedLocaleList()
    {
        var dir = AppContext.BaseDirectory; while (!File.Exists(Path.Combine(dir, "config", "i18n-locales.json"))) dir = Path.GetDirectoryName(dir)!;
        var ids = JsonDocument.Parse(File.ReadAllText(Path.Combine(dir, "config", "i18n-locales.json"))).RootElement.GetProperty("locales").EnumerateArray().Select(l => l.GetProperty("dotnet").GetString()!).ToArray();
        Assert.Equal(ids, AppLanguage.Choices.Select(c => c.Id).ToArray()); Assert.Equal(43, ids.Length);
        Assert.Contains(("ja", "日本語"), AppLanguage.Choices);
    }

    [Fact]
    public void TimeWordsFollowTheAppLanguageNotTheRegion()
    {
        var region = System.Globalization.CultureInfo.CurrentCulture; var language = System.Globalization.CultureInfo.CurrentUICulture;
        try
        {
            System.Globalization.CultureInfo.CurrentCulture = System.Globalization.CultureInfo.GetCultureInfo("ja-JP");
            System.Globalization.CultureInfo.CurrentUICulture = System.Globalization.CultureInfo.GetCultureInfo("en");
            var at = new DateTimeOffset(new DateTime(2026, 12, 28, 22, 20, 0, DateTimeKind.Local));
            Assert.Equal("10:20 PM", BellTeam.Core.Timeline.ShortTime(at, at));
            Assert.Equal("Dec 28 (Mon) 22:20", BellTeam.Core.Timeline.LongTime(at));
        }
        finally { System.Globalization.CultureInfo.CurrentCulture = region; System.Globalization.CultureInfo.CurrentUICulture = language; }
    }

    [Fact]
    public void SaveThenLoadKeepsTheChoiceAndSystemIsEmpty()
    {
        // Stored(), not Load(): Load changes the process UI culture, which other tests in parallel would see.
        Fresh(); Assert.Equal("", AppLanguage.Stored());
        AppLanguage.Save("ko"); AppLanguage.Save("ko"); Assert.Equal("ko", AppLanguage.Stored());
        Assert.Throws<ArgumentException>(() => AppLanguage.Save("xx"));
        AppLanguage.Save(""); Assert.Equal("", AppLanguage.Stored());
    }

    [Fact]
    public async Task AReadNamesTheOverrideOrElseTheOsLanguage()
    {
        Fresh(); AppLanguage.Save("");
        // The handler is private; the header is read from a real request through AppLanguage.Api.
        var header = await Header("pt-BR"); Assert.Equal("pt-BR", header);
        Assert.Equal(System.Globalization.CultureInfo.CurrentUICulture.Name, await Header(""));
    }

    // F5(2): the Guide Bot is written in the language of this request, so the OS language is named even without an override.
    [Fact]
    public async Task TheHarnessChoiceAndEveryReadNameTheOsLanguage()
    {
        Fresh(); AppLanguage.Save("");
        var seen = new List<string>();
        using var api = new BellTeam.Core.BellApi(new("http://localhost/"), new StubHandler((request, _) => { seen.Add(request.Headers.AcceptLanguage.ToString()); return Task.FromResult(StubHandler.Json("""{"phase":"ready","harnesses":[],"complete":false}""")); }));
        var before = System.Globalization.CultureInfo.CurrentUICulture;
        try
        {
            System.Globalization.CultureInfo.CurrentUICulture = System.Globalization.CultureInfo.GetCultureInfo("de-DE");
            var setup = new BellTeam.Core.SetupApi(api); await setup.SelectAsync("codex"); await setup.StatusAsync();
            await api.GetAsync<JsonElement>("/api/owner?avatar=omit"); await api.GetAsync<JsonElement>("/api/owner");
            await api.PostAsync<JsonElement>("/api/x", new { });
        }
        finally { System.Globalization.CultureInfo.CurrentUICulture = before; }
        Assert.Equal(["de-DE", "de-DE", "de-DE", "de-DE", ""], seen);
    }

    [Fact]
    public void AFreePeriodOfOneIsSingularInEnglish()
    {
        var before = System.Globalization.CultureInfo.CurrentUICulture;
        try
        {
            System.Globalization.CultureInfo.CurrentUICulture = System.Globalization.CultureInfo.GetCultureInfo("en-US");
            Assert.Equal("Free for the first 1 month.", BellTeam.Core.StoreAccountText.FreeFirst("P1M"));
            Assert.Equal("Free for the first 3 months.", BellTeam.Core.StoreAccountText.FreeFirst("P3M"));
        }
        finally { System.Globalization.CultureInfo.CurrentUICulture = before; }
    }

    // F17: a non-Japanese UI opens the English server guide.
    [Theory]
    [InlineData("ja-JP", "server-installation.md")]
    [InlineData("en-US", "server-installation.en.md")]
    [InlineData("de-DE", "server-installation.en.md")]
    public void TheServerGuideFollowsTheUiLanguage(string culture, string document)
    {
        var before = System.Globalization.CultureInfo.CurrentUICulture;
        try
        {
            System.Globalization.CultureInfo.CurrentUICulture = System.Globalization.CultureInfo.GetCultureInfo(culture);
            Assert.Equal(document, BellTeam.Core.AppLanguage.ServerGuideDocument);
            Assert.NotEmpty(BellTeam.App.EmbeddedAsset.Text(BellTeam.Core.AppLanguage.ServerGuideDocument));
            Assert.EndsWith("/docs/" + document, BellTeam.App.EmbeddedAsset.ProductUrl(BellTeam.Core.AppLanguage.ServerGuideUrlKey).AbsoluteUri);
        }
        finally { System.Globalization.CultureInfo.CurrentUICulture = before; }
    }

    private static async Task<string?> Header(string id)
    {
        AppLanguage.Save(id);
        // A port the OS says is free: a random one may be taken, and Start() then throws.
        var probe = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0); probe.Start(); var port = ((IPEndPoint)probe.LocalEndpoint).Port; probe.Stop();
        using var listener = new HttpListener(); listener.Prefixes.Add($"http://127.0.0.1:{port}/"); listener.Start();
        var served = Task.Run(async () => { var context = await listener.GetContextAsync(); var value = context.Request.Headers["Accept-Language"]; context.Response.ContentType = "application/json"; await context.Response.OutputStream.WriteAsync("{}"u8.ToArray()); context.Response.Close(); return value; });
        using var api = AppLanguage.Api(new Uri($"http://127.0.0.1:{port}/"));
        await api.GetAsync<JsonElement>("/x");
        return await served;
    }
}
