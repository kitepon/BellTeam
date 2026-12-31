using System.Net;
using System.Net.Http;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class OwnerLanguageTests
{
    [Theory]
    [InlineData("{\"name\":\"o\",\"language\":\"ja\"}", "ja")]
    [InlineData("{\"name\":\"o\",\"language\":\"\"}", "")]
    [InlineData("{\"name\":\"o\",\"language\":null}", null)]
    [InlineData("{\"name\":\"o\"}", null)]
    public async Task ReadsTheFieldOrItsAbsence(string owner, string? expected)
    {
        using var api = new BellApi(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(StubHandler.Json("{\"owner\":" + owner + "}"))));
        Assert.Equal(expected, (await new PlanningApi(api).OwnerAsync()).Owner.Language);
    }

    [Theory]
    [InlineData(HttpStatusCode.OK, "en", "en", false)]
    [InlineData(HttpStatusCode.BadRequest, "en", "ko", true)]
    public async Task SavesOnlyTheLanguageAndShowsTheStoredValueAfterAnError(HttpStatusCode status, string chosen, string shown, bool failed)
    {
        using var api = new BellApi(new("http://localhost/"), new StubHandler(async (request, token) =>
        {
            if (request.Method == HttpMethod.Get) return StubHandler.Json("{\"owner\":{\"name\":\"o\",\"language\":\"ko\"}}");
            using var body = JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token));
            Assert.Equal("language", Assert.Single(body.RootElement.EnumerateObject()).Name);
            return StubHandler.Json("{\"owner\":{\"name\":\"o\",\"language\":\"" + chosen + "\"}}", status);
        }));
        var (stored, error) = await new PlanningApi(api).ChooseOwnerLanguageAsync(chosen, "ja");
        Assert.Equal(shown, stored); Assert.Equal(failed, error is not null);
    }

    [Fact]
    public void TheProfileEditorNeverSendsTheLanguage()
        => Assert.Empty(new OwnerProfile { Name = "o", Language = "ja" }.ChangesFrom(new() { Name = "o", Language = "en" }));
}
