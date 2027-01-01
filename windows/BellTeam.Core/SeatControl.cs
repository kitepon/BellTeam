using System.Net;
using System.Net.Http;
using System.Text.Json.Serialization;

namespace BellTeam.Core;

public sealed record SeatEffectiveState
{
    public string? Model { get; init; }
    public string? Effort { get; init; }
    public string? Mode { get; init; }
    [JsonPropertyName("auto_approve")] public bool? AutoApprove { get; init; }
    [JsonPropertyName("available_modes")] public string[]? AvailableModes { get; init; }
}

public sealed record SeatMcpServerEntry
{
    public string? Name { get; init; }
    public string? ServerName { get; init; }
    public string? Status { get; init; }
    public bool? Enabled { get; init; }
    public string DisplayName => !string.IsNullOrWhiteSpace(Name) ? Name : (!string.IsNullOrWhiteSpace(ServerName) ? ServerName : "MCP");
}

public sealed record SeatInspectionSnapshot
{
    public string? Schema { get; init; }
    public string? BotId { get; init; }
    public string? Harness { get; init; }
    public bool Machine { get; init; }
    public string? State { get; init; }
    public string InteractionMode { get; init; } = "default";
    public string RuntimeMode { get; init; } = "turbo";
    public bool PlanSupported { get; init; } = true;
    public SeatEffectiveState? Effective { get; init; }
    public SeatMcpServerEntry[]? McpServers { get; init; }
}

public sealed record SeatCapabilityEntry(string Status, string? Reason = null);

public sealed record SeatCapabilityState(
    string? State,
    [property: JsonPropertyName("temporary_availability")] string? TemporaryAvailability);

public sealed record SeatCapabilitiesSnapshot
{
    public string? Schema { get; init; }
    public string? Harness { get; init; }
    public SeatCapabilityState? Seat { get; init; }
    public Dictionary<string, SeatCapabilityEntry>? Capabilities { get; init; }
}

public enum SeatCapabilitiesReadStatus { Received, RouteUnavailable, MemberMissing, ObservationUnavailable }

public sealed record SeatCapabilitiesRead(SeatCapabilitiesReadStatus Status, SeatCapabilitiesSnapshot? Snapshot = null);

public sealed record SeatControlResult
{
    public bool Ok { get; init; }
    public string? InteractionMode { get; init; }
    public string? RuntimeMode { get; init; }
    public bool AppliedLive { get; init; }
    public string? Harness { get; init; }
    public SeatEffectiveState? Effective { get; init; }
}

public sealed record BotPatchEnvelope(Bot Bot);

public static class SeatControlApi
{
    public static readonly (string Id, string Label)[] AllHarnesses =
    [
        ("codex", "Codex"),
        ("claude", "Claude"),
        ("grok", "Grok"),
        ("cursor", "Cursor"),
        ("antigravity", "Antigravity"),
    ];

    // docs/architecture/modules/gemini-web §6: shown only when the server's model catalog returns it (developer hosts); never part of the fixed list.
    public const string GeminiWebId = "gemini-web";
    // Offered only when GET /api/models lists it (opencode-harness contract).
    public const string OpenCodeId = "opencode";

    // Without the server's AI list (HarnessList): gemini-web and opencode appear only when the model catalog lists them or the member already uses one.
    public static IEnumerable<(string Id, string Label)> MemberToday(ICollection<string> catalog, string saved) =>
        AllHarnesses.Concat(new (string Id, string Label)[] { (GeminiWebId, "Gemini Web"), (OpenCodeId, "OpenCode") }.Where(item => catalog.Contains(item.Id) || saved == item.Id));

    public static bool PlanSupported(string? harness) => !string.Equals(harness, "grok", StringComparison.OrdinalIgnoreCase);

    public static string[] CapabilityLines(SeatCapabilitiesSnapshot? caps)
    {
        if (caps?.Capabilities is null || caps.Capabilities.Count == 0) return [];
        (string Key, string Title)[] items =
        [
            ("mode_selection", CoreStrings.SeatControl_CapabilityLines_1),
            ("inspection", CoreStrings.SeatControl_CapabilityLines_2),
            ("mcp_controls", CoreStrings.SeatControl_CapabilityLines_3),
            ("stream_read", CoreStrings.SeatControl_CapabilityLines_4),
        ];
        var lines = new List<string>();
        foreach (var (key, title) in items)
        {
            if (!caps.Capabilities.TryGetValue(key, out var entry)) continue;
            var mark = entry.Status == "supported" ? "✓" : entry.Status == "unsupported" ? "−" : "?";
            lines.Add($"{mark} {title}");
        }
        return [.. lines];
    }

    public static Task<SeatInspectionSnapshot> GetSeatInspectionAsync(this BellApi api, string botId, CancellationToken token = default) =>
        api.GetAsync<SeatInspectionSnapshot>($"/api/bots/{Uri.EscapeDataString(botId)}/seat-inspection", token);

    public static Task<SeatCapabilitiesSnapshot> GetSeatCapabilitiesAsync(this BellApi api, string botId, CancellationToken token = default) =>
        api.GetAsync<SeatCapabilitiesSnapshot>($"/api/bots/{Uri.EscapeDataString(botId)}/seat-capabilities", token);

    public static async Task<SeatCapabilitiesRead> ReadSeatCapabilitiesAsync(this BellApi api, string botId, CancellationToken token = default)
    {
        try
        {
            var snapshot = await api.GetSeatCapabilitiesAsync(botId, token);
            if (snapshot.Schema != "bellteam.seat-capabilities.v1") return new(SeatCapabilitiesReadStatus.ObservationUnavailable);
            return new(snapshot.Seat is null || snapshot.Capabilities is null
                ? SeatCapabilitiesReadStatus.ObservationUnavailable : SeatCapabilitiesReadStatus.Received, snapshot);
        }
        catch (BellApiException error) when (error is { Status: HttpStatusCode.NotFound, Code: "BOT_NOT_FOUND" })
        {
            return new(SeatCapabilitiesReadStatus.MemberMissing);
        }
        catch (BellApiException error) when (error.Status is HttpStatusCode.NotFound or HttpStatusCode.MethodNotAllowed or HttpStatusCode.NotImplemented)
        {
            return new(SeatCapabilitiesReadStatus.RouteUnavailable);
        }
        catch (BellApiException error) when (error is { Status: HttpStatusCode.ServiceUnavailable, Code: "SEAT_CAPABILITIES_UNAVAILABLE" })
        {
            return new(SeatCapabilitiesReadStatus.ObservationUnavailable);
        }
    }

    public static Task<SeatControlResult> SetSeatModesAsync(this BellApi api, string botId, string interactionMode, string runtimeMode, CancellationToken token = default) =>
        api.PostAsync<SeatControlResult>($"/api/bots/{Uri.EscapeDataString(botId)}/seat-control", new
        {
            type = "set_modes",
            interactionMode,
            runtimeMode,
        }, token);

    public static Task<SeatControlResult> ReconnectSeatMcpAsync(this BellApi api, string botId, string serverName, CancellationToken token = default) =>
        api.PostAsync<SeatControlResult>($"/api/bots/{Uri.EscapeDataString(botId)}/seat-control", new
        {
            type = "mcp_reconnect",
            serverName,
        }, token);

    public static async Task<Bot> PatchBotModelAsync(this BellApi api, string botId, string model, string reasoningEffort, bool fastMode, bool originalFastMode, CancellationToken token = default)
    {
        var body = new Dictionary<string, object>
        {
            ["model"] = model,
            ["reasoningEffort"] = reasoningEffort,
        };
        if (fastMode != originalFastMode) body["fastMode"] = fastMode;
        var envelope = await api.WriteAsync<BotPatchEnvelope>(HttpMethod.Patch, $"/api/bots/{Uri.EscapeDataString(botId)}", body, token);
        return envelope.Bot;
    }
}
