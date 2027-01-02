using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

public sealed class RoutingSettingsTests
{
    private const string SampleRoutingJson = """
        {
          "schema": "bellteam.routing-settings.v1",
          "revision": "rev-1",
          "providers": { "typesafe": { "configured": true }, "gemini": { "configured": false } },
          "priority": "typesafe",
          "features": { "roomRouting": true, "cloneOffload": false },
          "runtime": {
            "state": "fallback",
            "activeProvider": "gemini",
            "fallbackFrom": "typesafe",
            "fallbackReason": "rate_limit",
            "cooldownUntil": "2027-01-02T06:00:00Z",
            "message": "TypeSafe の制限に達したため切り替え中です。"
          },
          "error": null
        }
        """;

    [Fact]
    public void ReadParsesFullSnapshotAndDerivedStatus()
    {
        using var doc = JsonDocument.Parse(SampleRoutingJson);
        var r = RoutingSettings.Read(doc.RootElement);
        Assert.Equal("bellteam.routing-settings.v1", r.Schema);
        Assert.Equal("rev-1", r.Revision);
        Assert.True(r.Providers.TypeSafe.Configured);
        Assert.False(r.Providers.Gemini.Configured);
        Assert.True(r.HasAnyKey);
        Assert.True(r.Enabled);
        Assert.Equal("enabled", r.Status);
        Assert.Equal("typesafe", r.EffectivePrimary);
        Assert.Equal("fallback", r.Runtime.State);
        Assert.Equal("gemini", r.Runtime.ActiveProvider);
        Assert.Equal("typesafe", r.Runtime.FallbackFrom);
        Assert.Equal("rate_limit", r.Runtime.FallbackReason);
        Assert.NotNull(r.Runtime.CooldownUntil);
        Assert.Null(r.Error);
    }

    [Theory]
    [InlineData("sk-valid_123!@#", true)]
    [InlineData("  sk-trimmed  ", true)]
    [InlineData("", false)]
    [InlineData("   ", false)]
    [InlineData("has space", false)]
    [InlineData("bad\0key", false)]
    [InlineData("非ASCII", false)]
    public void SymmetricApiKeyValidationMatchesAuditC6(string key, bool valid)
    {
        Assert.Equal(valid, RoutingSettings.IsValidApiKey(key));
    }

    [Fact]
    public void UpdateBodyOmitsUnchangedKeysAndTrimsChanged()
    {
        var body = new RoutingSettingsUpdate("rev-1", TypeSafeApiKey: null, GeminiApiKey: "  AIza-test  ", Priority: "gemini", Features: new(true, true)).ToBody();
        Assert.False(body.ContainsKey("typesafeApiKey"));
        Assert.Equal("AIza-test", body["geminiApiKey"]);
        Assert.Equal("gemini", body["priority"]);
        Assert.Equal("rev-1", body["revision"]);
    }

    [Fact]
    public async Task GetReturnsNullOn404ForOldServer()
    {
        var api = new BellApi(new Uri("http://localhost"), new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound))));
        Assert.Null(await new PlanningApi(api).RoutingSettingsAsync());
    }

    [Fact]
    public async Task SaveReturnsRoutingAndSettingOn200()
    {
        var sent = "";
        var api = new BellApi(new Uri("http://localhost"), new StubHandler(async (req, ct) =>
        {
            sent = await req.Content!.ReadAsStringAsync(ct);
            var json = $"{{\"routing\":{SampleRoutingJson},\"setting\":{{\"id\":\"routing\",\"title\":\"振り分け専用 AI\",\"enabled\":true,\"status\":\"enabled\",\"fields\":[]}}}}";
            return StubHandler.Json(json);
        }));
        var res = await new PlanningApi(api).SaveRoutingSettingsAsync(new RoutingSettingsUpdate("rev-1", TypeSafeApiKey: "", Priority: "gemini", Features: new(true, false)));
        Assert.Contains("\"typesafeApiKey\":\"\"", sent);
        Assert.Equal("rev-1", res.Routing.Revision);
        Assert.Equal("routing", res.Setting!.Id);
    }

    [Fact]
    public async Task SaveThrowsConflictWithServerRoutingOn409()
    {
        var api = new BellApi(new Uri("http://localhost"), new StubHandler((_, _) =>
        {
            var json = $$"""{"error":"ROUTING_REVISION_CONFLICT","routing":{{SampleRoutingJson}}}""";
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.Conflict) { Content = new StringContent(json, Encoding.UTF8, "application/json") });
        }));
        var ex = await Assert.ThrowsAsync<RoutingSettingsException>(() => new PlanningApi(api).SaveRoutingSettingsAsync(new RoutingSettingsUpdate("stale")));
        Assert.True(ex.IsConflict);
        Assert.Equal("ROUTING_REVISION_CONFLICT", ex.Code);
        Assert.NotNull(ex.ConflictRouting);
        Assert.Equal("rev-1", ex.ConflictRouting!.Revision);
    }

    [Theory]
    [InlineData("ROUTING_KEY_REQUIRED")]
    [InlineData("ROUTING_INPUT_INVALID")]
    public async Task SaveMaps400ErrorsWithoutEchoingSecret(string code)
    {
        var api = new BellApi(new Uri("http://localhost"), new StubHandler((_, _) =>
        {
            var json = $$"""{"error":"{{code}}","message":"leaked-secret-value"}""";
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.BadRequest) { Content = new StringContent(json, Encoding.UTF8, "application/json") });
        }));
        var ex = await Assert.ThrowsAsync<RoutingSettingsException>(() => new PlanningApi(api).SaveRoutingSettingsAsync(new RoutingSettingsUpdate("rev-1", GeminiApiKey: "leaked-secret-value")));
        Assert.Equal(HttpStatusCode.BadRequest, ex.Status);
        Assert.Equal(code, ex.Code);
        Assert.DoesNotContain("leaked-secret-value", ex.Message);
    }

    [Fact]
    public void GuardBlocksClearingLastKeyWhileAnyFeatureEnabled()
    {
        var snapshot = new RoutingSettings(
            RoutingSettings.SchemaId, "rev-1",
            new(new(true), new(false)),
            RoutingSettings.PriorityTypeSafe,
            new(true, false),
            new("normal", "typesafe", null, null, null, null),
            null);
        Assert.NotNull(BellTeam.App.RoutingSettingsView.GuardProblem(snapshot, new("rev-1", TypeSafeApiKey: "", Features: new(true, false))));
        Assert.NotNull(BellTeam.App.RoutingSettingsView.GuardProblem(snapshot, new("rev-1", TypeSafeApiKey: "", Features: new(false, true))));
        Assert.Null(BellTeam.App.RoutingSettingsView.GuardProblem(snapshot, new("rev-1", TypeSafeApiKey: "", Features: new(false, false))));
        Assert.Null(BellTeam.App.RoutingSettingsView.GuardProblem(snapshot, new("rev-1", TypeSafeApiKey: "", GeminiApiKey: "AIza-new", Features: new(true, false))));
        Assert.NotNull(BellTeam.App.RoutingSettingsView.GuardProblem(snapshot, new("rev-1", GeminiApiKey: "has space", Features: new(true, false))));
    }
}
