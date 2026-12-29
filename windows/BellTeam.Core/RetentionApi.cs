using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace BellTeam.Core;

// Data retention client; contract docs/architecture/modules/runtime/data-retention.md "Settings screen and HTTP", Owner-only /api/retention.
// Shared by every .NET client (Windows, Linux, Android). The reason texts and design texts belong to each app.

/// <summary>A kind's period: a number of days, or never (Days is null, "never" on the wire).</summary>
[JsonConverter(typeof(RetentionPeriodConverter))]
public readonly record struct RetentionPeriod(int? Days)
{
    public static readonly RetentionPeriod Never = new((int?)null);
    // The choices the server accepts, in screen order.
    public static readonly IReadOnlyList<RetentionPeriod> Choices = [new(7), new(14), new(30), new(90), new(180), new(365), Never];
}

public sealed class RetentionPeriodConverter : JsonConverter<RetentionPeriod>
{
    public override RetentionPeriod Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options) =>
        reader.TokenType == JsonTokenType.Number ? new(reader.GetInt32())
        : reader.TokenType == JsonTokenType.String && reader.GetString() == "never" ? RetentionPeriod.Never
        : throw new JsonException("retention period");

    public override void Write(Utf8JsonWriter writer, RetentionPeriod value, JsonSerializerOptions options)
    {
        if (value.Days is { } days) writer.WriteNumberValue(days); else writer.WriteStringValue("never");
    }
}

// Days holds only the kinds the server offers: show and send only those (a kind left out keeps its saved value).
public sealed record RetentionPolicy(int Version, string Mode, string? Destination, Dictionary<string, RetentionPeriod> Days);
public sealed record RetentionSignIn(string UserCode, string VerificationUrl, DateTimeOffset ExpiresAt);
public sealed record RetentionDestination(bool Ready, string? Reason = null, string? Server = null, int? Port = null, string? Share = null, string? Folder = null, string? User = null, RetentionSignIn? SignIn = null);
public sealed record RetentionFailure(string Kind, string Error, string? Item = null);
public sealed record RetentionRun(DateTimeOffset LastRunAt, string? Blocked, int Removed, int Moved, RetentionFailure[] Failed);
// Policy is null when the saved file cannot be read: select nothing, and saving needs a choice. Waiting is "no_choice" while the run is held.
public sealed record RetentionState(RetentionPolicy? Policy, Dictionary<string, RetentionDestination> Destinations, RetentionRun? LastRun, string? Waiting);

/// <summary>A NAS setup request. A class, not a record, so no generated ToString can print the password.</summary>
public sealed class RetentionNas(string server, string share, string folder, string user, string password, int? port = null)
{
    public string Kind => "nas";
    public string Server { get; } = server;
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public int? Port { get; } = port;
    public string Share { get; } = share;
    public string Folder { get; } = folder;
    public string User { get; } = user;
    public string Password { get; } = password;
}

public static class Retention
{
    public const string Path = "/api/retention";
    public const string DeleteMode = "delete", MoveMode = "move", Nas = "nas", Drive = "drive", NoChoice = "no_choice";
    // The server answers a NAS setup within 60 seconds.
    public static readonly TimeSpan NasLimit = TimeSpan.FromSeconds(90);

    public static Task<RetentionState> ReadAsync(BellApi api, CancellationToken token = default) => api.GetAsync<RetentionState>(Path, token);

    /// <summary>The server has no retention (404) or cannot run it (503): hide the entry.</summary>
    public static bool Unavailable(Exception error) => error is BellApiException { Status: HttpStatusCode.NotFound or HttpStatusCode.ServiceUnavailable };

    public static async Task<RetentionPolicy> SaveAsync(BellApi api, RetentionPolicy policy, CancellationToken token = default) =>
        (await api.WriteAsync<PolicyAnswer>(HttpMethod.Put, Path + "/policy", policy, token)).Policy;

    // Refused setup: BellApiException with Status 422 and Reason (the contract's closed list), or 400 for a bad field. Setting up does not select it.
    public static async Task<RetentionDestination> SetNasAsync(BellApi api, RetentionNas nas, CancellationToken token = default) =>
        (await api.PostAsync<DestinationAnswer>(Path + "/destination", nas, token, NasLimit)).Destination;

    // Starts (or restarts, with a new code) the Google Drive sign-in; its progress is read with ReadAsync.
    public static async Task<RetentionDestination> SignInDriveAsync(BellApi api, CancellationToken token = default) =>
        (await api.PostAsync<DestinationAnswer>(Path + "/destination", new { kind = Drive }, token)).Destination;

    private sealed record PolicyAnswer(RetentionPolicy Policy);
    private sealed record DestinationAnswer(RetentionDestination Destination);
}
