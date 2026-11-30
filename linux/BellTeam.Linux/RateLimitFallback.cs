using System.Text.Json.Serialization;
using BellTeam.Core;

namespace BellTeam.Linux;

internal sealed record FallbackStep(string Harness, string Model,
    [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? ReasoningEffort = null);
internal sealed record FallbackPattern(FallbackStep[] Steps);
internal sealed record FallbackRecord(string? Revision, FallbackPattern[] Patterns);
internal sealed record FallbackResponse([property: JsonRequired] FallbackRecord RateLimitFallback);

internal static class RateLimitFallback
{
    private const string Path = "/api/settings/rateLimitFallback";
    internal const int MaxPatterns = 10;
    internal const int MaxSteps = 5;
    internal static readonly (string Id, string Label)[] Harnesses =
        [("claude", "Claude"), ("codex", "Codex"), ("grok", "Grok"), ("cursor", "Cursor"), ("antigravity", "Antigravity")];

    internal static async Task<FallbackRecord> ReadAsync(BellApi api, CancellationToken token)
        => (await api.GetAsync<FallbackResponse>(Path, token)).RateLimitFallback;

    internal static async Task<FallbackRecord> SaveAsync(BellApi api, FallbackRecord current, FallbackPattern[] patterns, CancellationToken token)
    {
        var body = new Dictionary<string, object?> { ["expectedRevision"] = current.Revision, ["patterns"] = patterns };
        return (await api.WriteAsync<FallbackResponse>(HttpMethod.Patch, Path, body, token)).RateLimitFallback;
    }

    internal static bool SamePatterns(IReadOnlyList<FallbackPattern> draft, IReadOnlyList<FallbackPattern> stored)
        => draft.Count == stored.Count && draft.Zip(stored).All(pair => pair.First.Steps.SequenceEqual(pair.Second.Steps));

    internal static (int First, int Second)? OverlappingHomes(IReadOnlyList<FallbackPattern> patterns)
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
