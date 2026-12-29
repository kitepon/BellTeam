using System.Net;
using System.Net.Http;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class RetentionApiTests
{
    [Fact]
    public async Task StateIsReadAndPolicyIsSentAsTheContractSays()
    {
        var sent = new List<string>();
        var api = new BellApi(new Uri("http://localhost"), new StubHandler(async (request, token) =>
        {
            sent.Add(request.Method + " " + request.RequestUri!.AbsolutePath + (request.Content is { } content ? " " + await content.ReadAsStringAsync(token) : ""));
            return StubHandler.Json(request.Method == HttpMethod.Get
                ? """{"policy":{"version":1,"mode":"delete","destination":null,"days":{"chat":90,"workdirs":"never"}},"destinations":{"nas":{"ready":false,"reason":"not_configured"}},"lastRun":null,"waiting":"no_choice"}"""
                : request.Method == HttpMethod.Put ? """{"policy":{"version":1,"mode":"delete","destination":null,"days":{"workdirs":"never"}}}"""
                : """{"destination":{"ready":true,"server":"h","port":445,"share":"s","folder":"","user":"u"}}""");
        }));
        var state = await Retention.ReadAsync(api);
        Assert.Equal(new RetentionPeriod(90), state.Policy!.Days["chat"]);
        Assert.Equal(RetentionPeriod.Never, state.Policy.Days["workdirs"]);
        Assert.Equal((Retention.NoChoice, "not_configured"), (state.Waiting, state.Destinations[Retention.Nas].Reason));
        await Retention.SaveAsync(api, state.Policy);
        Assert.True((await Retention.SetNasAsync(api, new("h", "s", "", "u", "secret"))).Ready);
        Assert.Equal("""PUT /api/retention/policy {"version":1,"mode":"delete","destination":null,"days":{"chat":90,"workdirs":"never"}}""", sent[1]);
        Assert.Equal("""POST /api/retention/destination {"kind":"nas","server":"h","share":"s","folder":"","user":"u","password":"secret"}""", sent[2]);
    }

    [Fact]
    public async Task ARefusedSetupGivesItsReasonAndAMissingRouteHidesTheEntry()
    {
        var api = new BellApi(new Uri("http://localhost"), new StubHandler((request, _) => Task.FromResult(request.Method == HttpMethod.Get
            ? StubHandler.Json("""{"error":"NOT_FOUND"}""", HttpStatusCode.NotFound)
            : StubHandler.Json("""{"error":"RETENTION_DESTINATION_UNREACHABLE","reason":"auth_failed"}""", HttpStatusCode.UnprocessableEntity))));
        Assert.True(Retention.Unavailable(await Assert.ThrowsAsync<BellApiException>(() => Retention.ReadAsync(api))));
        var refused = await Assert.ThrowsAsync<BellApiException>(() => Retention.SetNasAsync(api, new("h", "s", "f", "u", "p")));
        Assert.Equal((HttpStatusCode.UnprocessableEntity, "auth_failed"), (refused.Status, refused.Reason));
        Assert.False(Retention.Unavailable(refused));
    }
}
