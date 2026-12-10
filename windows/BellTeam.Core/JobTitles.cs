using System.Net.Http;
using System.Text.Json;

namespace BellTeam.Core;

// Job titles (役職), docs/architecture/modules/members/job-titles.md "HTTP routes". The server computes diff and affectedBots; the client only shows them.
public sealed record JobTitle(string Id, string Name, string Rules);
public sealed record JobTitleRef(string Id, string Name);
public sealed record JobTitleList(long Version, JobTitle[] Titles);
// A bot's title before / after (null = none); id is null when the server only knows the name (members/job-titles.md, fixtures test/fixtures/job-titles).
public sealed record AffectedTitle(string? Id, string Name);
public sealed record AffectedBot(string Id, string Name, AffectedTitle? From, AffectedTitle? To)
{
    [System.Text.Json.Serialization.JsonIgnore] public string FromText => From?.Name ?? "";
    [System.Text.Json.Serialization.JsonIgnore] public string ToText => To?.Name ?? "";
}
public sealed record JobTitleRequester(string Id, string Name);
// One changed title: op create|update|delete, and the server's diff lines (shown as given, never recomputed).
public sealed record JobTitleDiffEntry(string Op, string? Id, string Name, string Lines);
public sealed record JobTitleRequest(string Id, JobTitleRequester Requester, string Reason, string State, JobTitleDiffEntry[]? Diff, AffectedBot[] AffectedBots)
{
    public bool Pending => State == "pending";
    public string DiffText => string.Join("\n\n", (Diff ?? []).Select(entry => entry.Lines));
}
// A refused decision carries error {code,status} and no ok key; an applied one has none.
public sealed record JobTitleDecisionError(string Code, int Status);
public sealed record JobTitleDecision(string Id, string State, JobTitleDecisionError? Error)
{
    public bool Failed => Error is not null;
}
public sealed record JobTitleDecisionList(JobTitleDecision[] Results);
public sealed record JobTitleRequestList(JobTitleRequest[] Requests);

public static class JobTitles
{
    public const string Topic = "job-titles";
    public static Task<JobTitleList> ListAsync(BellApi api, CancellationToken token = default) => api.GetAsync<JobTitleList>("/api/job-titles", token);
    public static async Task<JobTitleRequest[]> PendingAsync(BellApi api, CancellationToken token = default) => (await api.GetAsync<JobTitleRequestList>("/api/job-title-requests?state=pending", token)).Requests;
    public static Task<JsonElement> DecideAsync(BellApi api, string id, bool approve, CancellationToken token = default) => api.PostAsync<JsonElement>("/api/job-title-requests/" + Uri.EscapeDataString(id) + (approve ? "/approve" : "/reject"), new { }, token);
    // Each id is applied or refused on its own: one result per id, in the order given.
    public static async Task<JobTitleDecision[]> DecideAllAsync(BellApi api, IEnumerable<string> ids, bool approve, CancellationToken token = default) => (await api.PostAsync<JobTitleDecisionList>("/api/job-title-requests/decision", new { ids = ids.ToArray(), decision = approve ? "approve" : "reject" }, token)).Results;
    // The change notice is a "messages" event without a type: {"all":false,"topics":["job-titles"],...}.
    public static bool IsNotice(JsonElement item) => item.ValueKind == JsonValueKind.Object && item.TryGetProperty("topics", out var topics) && topics.ValueKind == JsonValueKind.Array && topics.EnumerateArray().Any(topic => topic.ValueKind == JsonValueKind.String && topic.GetString() == Topic);
    public static Task<JsonElement> CreateAsync(BellApi api, string name, string rules, long baseVersion, CancellationToken token = default) => api.PostAsync<JsonElement>("/api/job-titles", new { name, rules, baseVersion }, token);
    public static Task<JsonElement> UpdateAsync(BellApi api, string id, string name, string rules, long baseVersion, CancellationToken token = default) => api.WriteAsync<JsonElement>(HttpMethod.Put, "/api/job-titles/" + Uri.EscapeDataString(id), new { name, rules, baseVersion }, token);
    public static Task DeleteAsync(BellApi api, string id, long baseVersion, CancellationToken token = default) => api.DeleteAsync("/api/job-titles/" + Uri.EscapeDataString(id) + "?baseVersion=" + baseVersion, token);
    // "" = none.
    public static Task<JsonElement> AssignAsync(BellApi api, string botId, string jobTitleId, CancellationToken token = default) => api.WriteAsync<JsonElement>(HttpMethod.Put, new ChatTarget(botId, false).Path + "/job-title", new { jobTitleId }, token);
}
