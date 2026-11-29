using System.Net;
using System.Text.Json.Serialization;

namespace BellTeam.Core;

public sealed record SeatCapabilityState(
    string? State,
    [property: JsonPropertyName("temporary_availability")] string? TemporaryAvailability,
    [property: JsonPropertyName("availability_reason")] string? AvailabilityReason);

public sealed record SeatCapabilityOperation(string? Status, string? Reason);

public sealed record SeatCapabilitiesSnapshot(
    string? Schema,
    SeatCapabilityState? Seat,
    IReadOnlyDictionary<string, SeatCapabilityOperation>? Capabilities);

public enum SeatCapabilitiesReadStatus
{
    Received,
    RouteUnavailable,
    ObservationUnavailable,
    MemberMissing
}

public sealed record SeatCapabilitiesRead(SeatCapabilitiesReadStatus Status, SeatCapabilitiesSnapshot? Snapshot = null);

public static class SeatCapabilitiesApi
{
    public static async Task<SeatCapabilitiesRead> ReadSeatCapabilitiesAsync(this BellApi api, string botId, CancellationToken token = default)
    {
        try
        {
            var path = new ChatTarget(botId, false).Path + "/seat-capabilities";
            var snapshot = await api.GetAsync<SeatCapabilitiesSnapshot>(path, token);
            return snapshot.Schema == "bellteam.seat-capabilities.v1" && snapshot.Seat is not null && snapshot.Capabilities is not null
                ? new(SeatCapabilitiesReadStatus.Received, snapshot)
                : new(SeatCapabilitiesReadStatus.ObservationUnavailable);
        }
        catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound)
        {
            return new(error.Code == "BOT_NOT_FOUND"
                ? SeatCapabilitiesReadStatus.MemberMissing
                : SeatCapabilitiesReadStatus.RouteUnavailable);
        }
        catch (BellApiException error) when (error is { Status: HttpStatusCode.ServiceUnavailable, Code: "SEAT_CAPABILITIES_UNAVAILABLE" })
        {
            return new(SeatCapabilitiesReadStatus.ObservationUnavailable);
        }
    }
}
