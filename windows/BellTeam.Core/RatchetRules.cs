using System.Net;
using System.Net.Http;
using System.Text.Json;

namespace BellTeam.Core;

// Prohibition Rules (Ratchet) client; contract docs/architecture/modules/web/ratchet-rules-api.md. Shared by every .NET client (Windows, Linux, Android).
public sealed record RatchetRule(string Id, string Level, string When, string Say, string? Fix, string Match, string[] Ok, string[] Bad);
public sealed record RatchetBuiltin(string Text, RatchetRule[] Rules);
public sealed record RatchetCustom(string Text, string Hash, RatchetRule[] Rules);
public sealed record RatchetRulesRecord(RatchetBuiltin Builtin, RatchetCustom Custom);
public sealed record RatchetError(string Code, int? Line, string Message);
public sealed record RatchetCheck(bool Ok, RatchetError[] Errors, RatchetRule[] Rules);

// The three answers of a save that the screen acts on; every other failure throws BellApiException (Status, Code = the server's "error").
public abstract record RatchetSave
{
    public sealed record Saved(string Hash, RatchetRule[] Rules) : RatchetSave;
    // The rules changed after they were read; Hash is the current one (an overwrite sends it as the next expect).
    public sealed record Conflict(string Hash) : RatchetSave;
    public sealed record Invalid(RatchetError[] Errors) : RatchetSave;
}

public static class RatchetRules
{
    public const string Path = "/api/ratchet-rules";
    public const string NoFileHash = "none";

    public static Task<RatchetRulesRecord> ReadAsync(BellApi api, CancellationToken token = default) => api.GetAsync<RatchetRulesRecord>(Path, token);

    public static Task<RatchetCheck> ValidateAsync(BellApi api, string text, CancellationToken token = default)
        => api.PostAsync<RatchetCheck>(Path + "/validate", new { text }, token);

    public static async Task<RatchetSave> SaveAsync(BellApi api, string text, string expect, CancellationToken token = default)
    {
        var (status, body) = await api.RawAsync(HttpMethod.Put, Path, new { text, expect }, token: token);
        var code = body is { ValueKind: JsonValueKind.Object } root && root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String ? error.GetString() : null;
        switch (status)
        {
            case 200: return new RatchetSave.Saved(body!.Value.GetProperty("hash").GetString()!, body.Value.GetProperty("rules").Deserialize<RatchetRule[]>(BellApi.Json)!);
            case 409 when code == "RATCHET_RULES_CONFLICT": return new RatchetSave.Conflict(body!.Value.GetProperty("hash").GetString()!);
            case 422 when code == "RATCHET_RULES_INVALID": return new RatchetSave.Invalid(body!.Value.GetProperty("errors").Deserialize<RatchetError[]>(BellApi.Json)!);
        }
        throw new BellApiException("BellTeam: " + (code ?? status.ToString()), (HttpStatusCode)status, code);
    }
}
