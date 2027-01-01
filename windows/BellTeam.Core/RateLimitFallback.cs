using System.Net.Http;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace BellTeam.Core;

public sealed record FallbackStep(string Harness, string Model,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ReasoningEffort = null);
public sealed record FallbackPattern(FallbackStep[] Steps);
public sealed record FallbackRecord(string? Revision, FallbackPattern[] Patterns);
public sealed record FallbackResponse([property: JsonRequired] FallbackRecord RateLimitFallback);

public static class RateLimitFallback
{
    private const string Path = "/api/settings/rateLimitFallback";
    public const int MaxPatterns = 10;
    public const int MaxSteps = 5;
    public static readonly (string Id, string Label)[] Harnesses =
        [("claude", "Claude"), ("codex", "Codex"), ("grok", "Grok"), ("cursor", "Cursor"), ("antigravity", "Antigravity"), (SeatControlApi.OpenCodeId, "OpenCode")];

    // gemini-web is a home (steps[0]) only, on developer servers; fallback targets are the CLIs and OpenCode (rate-limit-fallback.md).
    public static IEnumerable<(string Id, string Label)> Choices(int index, bool geminiWebListed, string current)
        => index == 0 && (geminiWebListed || current == SeatControlApi.GeminiWebId)
            ? Harnesses.Append((SeatControlApi.GeminiWebId, Label(SeatControlApi.GeminiWebId))) : Harnesses;

    public static string Label(string id) => id == SeatControlApi.GeminiWebId ? "Gemini Web"
        : Harnesses.FirstOrDefault(item => item.Id == id).Label ?? id;

    public static async Task<FallbackRecord> ReadAsync(BellApi api, CancellationToken token = default)
        => (await api.GetAsync<FallbackResponse>(Path, token)).RateLimitFallback;

    public static async Task<FallbackRecord> SaveAsync(BellApi api, FallbackRecord current, FallbackPattern[] patterns, CancellationToken token = default)
    {
        var body = new Dictionary<string, object?> { ["expectedRevision"] = current.Revision, ["patterns"] = patterns };
        return (await api.WriteAsync<FallbackResponse>(HttpMethod.Patch, Path, body, token)).RateLimitFallback;
    }

    public static bool SamePatterns(IReadOnlyList<FallbackPattern> draft, IReadOnlyList<FallbackPattern> stored)
        => draft.Count == stored.Count && draft.Zip(stored).All(pair => pair.First.Steps.SequenceEqual(pair.Second.Steps));

    private static readonly string[] ClaudeModelFamilies = ["fable", "opus", "sonnet", "haiku"];

    public static int? ActiveStep(FallbackPattern pattern, AccountsResponse? accounts, IReadOnlyDictionary<string, HarnessModels>? catalog = null)
    {
        if (accounts is null) return null;
        for (var i = 0; i < pattern.Steps.Length; i++)
        {
            if (i > 0 && IsSkipped(pattern.Steps[i], catalog)) continue;
            var limited = IsLimited(pattern.Steps[i], accounts);
            if (limited is null) return null;
            if (limited == false) return i == 0 ? null : i;
        }
        return null;
    }

    // opencode-seat.md: the server skips a google/ target while the key switch is off; /api/models lists google/ models only while it is on.
    private static bool IsSkipped(FallbackStep step, IReadOnlyDictionary<string, HarnessModels>? catalog)
        => step.Harness == SeatControlApi.OpenCodeId && step.Model.StartsWith("google/", StringComparison.Ordinal) && catalog is { Count: > 0 }
            && catalog.GetValueOrDefault(SeatControlApi.OpenCodeId)?.Models.Any(model => model.Id.StartsWith("google/", StringComparison.Ordinal)) != true;

    private static bool? IsLimited(FallbackStep step, AccountsResponse accounts)
    {
        if (step.Harness == "claude")
        {
            var knownLimited = accounts.Harnesses.FirstOrDefault(item => item.Harness == "claude")?.KnownLimited;
            var family = ClaudeModelFamilies.FirstOrDefault(family => step.Model.Contains(family, StringComparison.OrdinalIgnoreCase));
            return knownLimited?.Any(limit => limit.Scope == family || limit.Scope == "all");
        }

        if (accounts.FindHarness(step.Harness) is not { } harness) return false;
        var scope = step.Harness switch
        {
            "antigravity" => step.Model.Length != 0 && !step.Model.StartsWith("gemini-", StringComparison.Ordinal) ? "third_party" : null,
            // Registry scope model:<name>, the version prefix removed (harness-accounts.md "Gemini Web in the account list").
            SeatControlApi.GeminiWebId => step.Model is "" or SeatControlApi.GeminiWebId ? null : "model:" + Regex.Replace(step.Model, "^[0-9]+-", ""),
            // opencode-seat.md "Rate-limit fallback": the Ultra trial and the API key have limits of their own.
            SeatControlApi.OpenCodeId => step.Model.StartsWith("google-ai-plan/", StringComparison.Ordinal) ? "trial" : step.Model.StartsWith("google/", StringComparison.Ordinal) ? "credit" : null,
            _ => step.Model
        };
        bool Limited(AccountSlot slot) => slot.Limits.Any(limit => limit.Scope == "all" || limit.Scope == scope ||
            step.Harness == "cursor" && step.Model.Length != 0 && limit.Scope == $"other_models:{step.Model}");
        return harness.Slots.Any(Limited);
    }

    public static (int First, int Second)? OverlappingHomes(IReadOnlyList<FallbackPattern> patterns)
    {
        for (var i = 0; i < patterns.Count; i++)
        {
            var first = patterns[i].Steps[0];
            if (first.Model.Length == 0) continue;
            for (var j = i + 1; j < patterns.Count; j++)
            {
                var second = patterns[j].Steps[0];
                if (first.Harness == second.Harness && first.Model == second.Model &&
                    (first.ReasoningEffort is null || second.ReasoningEffort is null || first.ReasoningEffort == second.ReasoningEffort))
                    return (i + 1, j + 1);
            }
        }
        return null;
    }
}
