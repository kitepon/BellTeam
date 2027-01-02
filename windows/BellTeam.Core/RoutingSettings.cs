using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace BellTeam.Core;

public sealed record RoutingProviderState(bool Configured);

public sealed record RoutingProviders(RoutingProviderState TypeSafe, RoutingProviderState Gemini);

public sealed record RoutingFeatures(bool RoomRouting, bool CloneOffload);

public sealed record RoutingRuntime(
    string State,
    string? ActiveProvider,
    string? FallbackFrom,
    string? FallbackReason,
    DateTimeOffset? CooldownUntil,
    string? Message);

public sealed record RoutingError(string? Code, string? Message);

public sealed record RoutingSettings(
    string Schema,
    string Revision,
    RoutingProviders Providers,
    string Priority,
    RoutingFeatures Features,
    RoutingRuntime Runtime,
    RoutingError? Error)
{
    public const string FeatureId = "routing";
    public const string SchemaId = "bellteam.routing-settings.v1";
    public const string PriorityTypeSafe = "typesafe";
    public const string PriorityGemini = "gemini";

    // Audit C6: symmetric validation for both TypeSafe and Google Gemini Paid keys.
    private static readonly Regex PrintableAsciiKey = new(@"^[\x21-\x7e]{1,512}$", RegexOptions.Compiled);

    public bool HasAnyKey => Providers.TypeSafe.Configured || Providers.Gemini.Configured;
    public bool Enabled => HasAnyKey && (Features.RoomRouting || Features.CloneOffload);
    public string Status => Error is not null ? "error" : !HasAnyKey ? "unconfigured" : Enabled ? "enabled" : "disabled";
    public string? EffectivePrimary =>
        !HasAnyKey ? null
        : Priority == PriorityGemini && Providers.Gemini.Configured ? PriorityGemini
        : Priority == PriorityTypeSafe && Providers.TypeSafe.Configured ? PriorityTypeSafe
        : Providers.TypeSafe.Configured ? PriorityTypeSafe
        : PriorityGemini;

    public static bool IsValidPriority(string? value) => value is PriorityTypeSafe or PriorityGemini;

    /// <summary>Validates a trimmed non-empty API key (printable ASCII 1..512, no NUL or whitespace).</summary>
    public static bool IsValidApiKey(string? value)
    {
        if (value is null) return false;
        var trimmed = value.Trim();
        return trimmed.Length > 0 && PrintableAsciiKey.IsMatch(trimmed);
    }

    public static RoutingSettings Read(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object) throw new BellApiException("Invalid routing settings payload.");
        var schema = Str(root, "schema") ?? SchemaId;
        var revision = Str(root, "revision") ?? "";
        var providersEl = root.TryGetProperty("providers", out var p) && p.ValueKind == JsonValueKind.Object ? p : default;
        var typesafe = Bool(providersEl, "typesafe", "configured");
        var gemini = Bool(providersEl, "gemini", "configured");
        var priority = Str(root, "priority") is { } pr && IsValidPriority(pr) ? pr : PriorityTypeSafe;
        var featuresEl = root.TryGetProperty("features", out var f) && f.ValueKind == JsonValueKind.Object ? f : default;
        var roomRouting = featuresEl.ValueKind == JsonValueKind.Object && featuresEl.TryGetProperty("roomRouting", out var rr) && rr.ValueKind == JsonValueKind.True;
        var cloneOffload = featuresEl.ValueKind == JsonValueKind.Object && featuresEl.TryGetProperty("cloneOffload", out var co) && co.ValueKind == JsonValueKind.True;
        var runtimeEl = root.TryGetProperty("runtime", out var rt) && rt.ValueKind == JsonValueKind.Object ? rt : default;
        var cooldownText = Str(runtimeEl, "cooldownUntil");
        DateTimeOffset? cooldown = cooldownText is not null && DateTimeOffset.TryParse(cooldownText, out var parsed) ? parsed : null;
        var runtime = new RoutingRuntime(
            Str(runtimeEl, "state") ?? "inactive",
            Str(runtimeEl, "activeProvider"),
            Str(runtimeEl, "fallbackFrom"),
            Str(runtimeEl, "fallbackReason"),
            cooldown,
            Str(runtimeEl, "message"));
        RoutingError? error = null;
        if (root.TryGetProperty("error", out var err) && err.ValueKind == JsonValueKind.Object)
            error = new RoutingError(Str(err, "code"), Str(err, "message"));
        return new RoutingSettings(schema, revision, new RoutingProviders(new(typesafe), new(gemini)), priority, new(roomRouting, cloneOffload), runtime, error);
    }

    private static string? Str(JsonElement el, string name) =>
        el.ValueKind == JsonValueKind.Object && el.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static bool Bool(JsonElement el, string parent, string name) =>
        el.ValueKind == JsonValueKind.Object && el.TryGetProperty(parent, out var p) && p.ValueKind == JsonValueKind.Object
        && p.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;
}

/// <summary>Structured PATCH /api/settings/routing body. For key fields: null = unchanged (omitted), "" = clear, non-empty = set.</summary>
public sealed record RoutingSettingsUpdate(
    string Revision,
    string? TypeSafeApiKey = null,
    string? GeminiApiKey = null,
    string? Priority = null,
    RoutingFeatures? Features = null)
{
    public Dictionary<string, object?> ToBody()
    {
        var body = new Dictionary<string, object?> { ["revision"] = Revision };
        if (TypeSafeApiKey is not null) body["typesafeApiKey"] = TypeSafeApiKey.Trim();
        if (GeminiApiKey is not null) body["geminiApiKey"] = GeminiApiKey.Trim();
        if (Priority is not null) body["priority"] = Priority;
        if (Features is not null) body["features"] = new Dictionary<string, bool> { ["roomRouting"] = Features.RoomRouting, ["cloneOffload"] = Features.CloneOffload };
        return body;
    }

    public bool WillHaveAnyKey(RoutingProviders current)
    {
        var ts = TypeSafeApiKey is null ? current.TypeSafe.Configured : TypeSafeApiKey.Trim().Length > 0;
        var gm = GeminiApiKey is null ? current.Gemini.Configured : GeminiApiKey.Trim().Length > 0;
        return ts || gm;
    }
}

public sealed record RoutingSaveResult(RoutingSettings Routing, FeatureSetting? Setting);

/// <summary>Refusal from /api/settings/routing with machine-readable code and optional latest server snapshot on 409 conflict.</summary>
public sealed class RoutingSettingsException(string message, HttpStatusCode? status, string? code = null, RoutingSettings? conflictRouting = null) : Exception(message)
{
    public HttpStatusCode? Status { get; } = status;
    public string? Code { get; } = code;
    public RoutingSettings? ConflictRouting { get; } = conflictRouting;
    public bool IsOldServer => Status == HttpStatusCode.NotFound;
    public bool IsConflict => Status == HttpStatusCode.Conflict && Code == "ROUTING_REVISION_CONFLICT";
}

internal static class RoutingSettingsTransport
{
    internal static async Task<RoutingSettings?> GetAsync(BellApi api, CancellationToken token)
    {
        var (status, body) = await api.RawAsync(HttpMethod.Get, "/api/settings/routing", token: token);
        if (status == (int)HttpStatusCode.NotFound) return null;
        if (status is < 200 or >= 300) throw ReadError(status, body);
        if (body is not { } root || !root.TryGetProperty("routing", out var routing))
            throw new BellApiException("Could not read routing settings.");
        return RoutingSettings.Read(routing);
    }

    internal static async Task<RoutingSaveResult> SaveAsync(BellApi api, RoutingSettingsUpdate update, CancellationToken token)
    {
        var (status, body) = await api.RawAsync(HttpMethod.Patch, "/api/settings/routing", update.ToBody(), token: token);
        if (status is >= 200 and < 300)
        {
            if (body is not { } root || !root.TryGetProperty("routing", out var routingEl))
                throw new BellApiException("Could not read saved routing settings.");
            var routing = RoutingSettings.Read(routingEl);
            var setting = root.TryGetProperty("setting", out var s) && s.ValueKind == JsonValueKind.Object ? FeatureSetting.Read(s) : null;
            return new RoutingSaveResult(routing, setting);
        }
        throw ReadError(status, body);
    }

    private static RoutingSettingsException ReadError(int status, JsonElement? body)
    {
        string? code = null;
        RoutingSettings? conflict = null;
        if (body is { } root && root.ValueKind == JsonValueKind.Object)
        {
            if (root.TryGetProperty("error", out var err))
            {
                if (err.ValueKind == JsonValueKind.String) code = err.GetString();
                else if (err.ValueKind == JsonValueKind.Object && err.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.String) code = c.GetString();
            }
            if (status == (int)HttpStatusCode.Conflict && root.TryGetProperty("routing", out var r) && r.ValueKind == JsonValueKind.Object)
                conflict = RoutingSettings.Read(r);
        }
        // Choose message by code only so server text can never echo a secret back; apps localize by Code.
        var message = code switch
        {
            "ROUTING_REVISION_CONFLICT" => "Routing settings were updated on another device.",
            "ROUTING_KEY_REQUIRED" => "A TypeSafe or Google Gemini API key is required to enable routing features.",
            "ROUTING_INPUT_INVALID" => "Invalid routing settings input.",
            _ => status == 404 ? "This server does not support unified routing settings." : "Could not save routing settings.",
        };
        return new RoutingSettingsException(message, (HttpStatusCode)status, code, conflict);
    }
}
