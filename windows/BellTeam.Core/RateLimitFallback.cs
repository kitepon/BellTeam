using System.Net.Http;
using System.Text.Json.Serialization;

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
        [("claude", "Claude"), ("codex", "Codex"), ("grok", "Grok"), ("cursor", "Cursor"), ("antigravity", "Antigravity")];

    public static async Task<FallbackRecord> ReadAsync(BellApi api, CancellationToken token = default)
        => (await api.GetAsync<FallbackResponse>(Path, token)).RateLimitFallback;

    public static async Task<FallbackRecord> SaveAsync(BellApi api, FallbackRecord current, FallbackPattern[] patterns, CancellationToken token = default)
    {
        var body = new Dictionary<string, object?> { ["expectedRevision"] = current.Revision, ["patterns"] = patterns };
        return (await api.WriteAsync<FallbackResponse>(HttpMethod.Patch, Path, body, token)).RateLimitFallback;
    }

    public static bool SamePatterns(IReadOnlyList<FallbackPattern> draft, IReadOnlyList<FallbackPattern> stored)
        => draft.Count == stored.Count && draft.Zip(stored).All(pair => pair.First.Steps.SequenceEqual(pair.Second.Steps));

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
