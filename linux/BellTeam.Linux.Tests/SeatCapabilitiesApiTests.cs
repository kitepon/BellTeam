using System.Net;
using System.Text;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class SeatCapabilitiesApiTests
{
    [Fact]
    public async Task CurrentOwnerSessionReadsLiveSeatEvenWhenSupportIsUnproven()
    {
        const string json = """
            {
              "schema": "bellteam.seat-capabilities.v1",
              "seat": { "state": "idle", "temporary_availability": "available", "availability_reason": null },
              "evidence": { "runtime": { "ok": false, "reason": "binding_generation_missing" } },
              "capabilities": {
                "stream_read": { "status": "unavailable", "reason": "binding_generation_missing" },
                "mode_selection": { "status": "unavailable", "reason": "operation_unpublished" }
              }
            }
            """;
        var handler = new SeatResponse(HttpStatusCode.OK, json);
        using var api = new BellApi(new Uri("http://localhost:1/"), handler) { SessionToken = "fixture" };
        var read = await api.ReadSeatCapabilitiesAsync("bot-a");

        Assert.Equal(SeatCapabilitiesReadStatus.Received, read.Status);
        Assert.Equal(("GET", "/api/bots/bot-a/seat-capabilities", "Bearer fixture"), handler.Request);
        var snapshot = Assert.IsType<SeatCapabilitiesSnapshot>(read.Snapshot);
        Assert.Equal("available", snapshot.Seat!.TemporaryAvailability);
        Assert.Equal("unavailable", snapshot.Capabilities!["stream_read"].Status);
    }

    [Theory]
    [InlineData(HttpStatusCode.NotFound, """{"error":"NOT_FOUND"}""", SeatCapabilitiesReadStatus.RouteUnavailable)]
    [InlineData(HttpStatusCode.NotFound, """{"error":"BOT_NOT_FOUND"}""", SeatCapabilitiesReadStatus.MemberMissing)]
    [InlineData(HttpStatusCode.ServiceUnavailable, """{"error":"SEAT_CAPABILITIES_UNAVAILABLE"}""", SeatCapabilitiesReadStatus.ObservationUnavailable)]
    [InlineData(HttpStatusCode.OK, """{"schema":"future","seat":{},"capabilities":{}}""", SeatCapabilitiesReadStatus.ObservationUnavailable)]
    public async Task ReturnsCompatibleReadStatus(HttpStatusCode code, string body, SeatCapabilitiesReadStatus expected)
    {
        using var api = new BellApi(new Uri("http://localhost:1/"), new SeatResponse(code, body));
        Assert.Equal(new SeatCapabilitiesRead(expected), await api.ReadSeatCapabilitiesAsync("bot-a"));
    }

    [Fact]
    public async Task UnauthorizedUsesTheExistingAuthRecovery()
    {
        using var api = new BellApi(new Uri("http://localhost:1/"), new SeatResponse(HttpStatusCode.Unauthorized, """{"error":"UNAUTHORIZED"}"""));
        bool reauthentication = false;
        api.AuthenticationRequired += () => reauthentication = true;
        var error = await Assert.ThrowsAsync<BellApiException>(() => api.ReadSeatCapabilitiesAsync("bot-a"));
        Assert.True(error.RequiresLogin);
        Assert.True(reauthentication);
    }

    private sealed class SeatResponse(HttpStatusCode status, string body) : HttpMessageHandler
    {
        public (string Method, string? Path, string? Authorization) Request { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Request = (request.Method.Method, request.RequestUri?.AbsolutePath, request.Headers.Authorization?.ToString());
            return Task.FromResult(new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }
}
