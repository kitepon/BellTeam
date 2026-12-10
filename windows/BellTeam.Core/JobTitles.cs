using System.Net.Http;
using System.Text.Json;

namespace BellTeam.Core;

// Job titles (役職), docs/architecture/modules/members/job-titles.md "HTTP routes". The server computes diff and affectedBots; the client only shows them.
public sealed record JobTitle(string Id, string Name, string Rules);
public sealed record JobTitleRef(string Id, string Name);
public sealed record JobTitleList(long Version, JobTitle[] Titles);
public sealed record AffectedBot(string Id, string Name, string? From, string? To)
{
    // shortcut: from/to are shown as the server sends them (a title name or empty); revisit if the contract fixes ids.
    [System.Text.Json.Serialization.JsonIgnore] public string FromText => From ?? "";
    [System.Text.Json.Serialization.JsonIgnore] public string ToText => To ?? "";
}
public sealed record JobTitleRequester(string Id, string Name);
public sealed record JobTitleRequest(string Id, JobTitleRequester Requester, string Reason, string State, JsonElement Diff, AffectedBot[] AffectedBots)
{
    public bool Pending => State == "pending";
    // The diff is the server's line list (or one text); lines are shown as given, never recomputed.
    public string DiffText => Diff.ValueKind switch
    {
        JsonValueKind.String => Diff.GetString() ?? "",
        JsonValueKind.Array => string.Join("\n", Diff.EnumerateArray().Select(line => line.ValueKind == JsonValueKind.String ? line.GetString() : line.GetRawText())),
        _ => "",
    };
}
public sealed record JobTitleRequestList(JobTitleRequest[] Requests);

public static class JobTitles
{
    public const string Topic = "job-titles";
    public static Task<JobTitleList> ListAsync(BellApi api, CancellationToken token = default) => api.GetAsync<JobTitleList>("/api/job-titles", token);
    public static async Task<JobTitleRequest[]> PendingAsync(BellApi api, CancellationToken token = default) => (await api.GetAsync<JobTitleRequestList>("/api/job-title-requests?state=pending", token)).Requests;
    public static Task<JsonElement> DecideAsync(BellApi api, string id, bool approve, CancellationToken token = default) => api.PostAsync<JsonElement>("/api/job-title-requests/" + Uri.EscapeDataString(id) + (approve ? "/approve" : "/reject"), new { }, token);
    // Each id is applied or refused on its own; the caller reads the list again for the outcome.
    public static Task<JsonElement> DecideAllAsync(BellApi api, IEnumerable<string> ids, bool approve, CancellationToken token = default) => api.PostAsync<JsonElement>("/api/job-title-requests/decision", new { ids = ids.ToArray(), decision = approve ? "approve" : "reject" }, token);
    public static Task<JsonElement> CreateAsync(BellApi api, string name, string rules, long baseVersion, CancellationToken token = default) => api.PostAsync<JsonElement>("/api/job-titles", new { name, rules, baseVersion }, token);
    public static Task<JsonElement> UpdateAsync(BellApi api, string id, string name, string rules, long baseVersion, CancellationToken token = default) => api.WriteAsync<JsonElement>(HttpMethod.Put, "/api/job-titles/" + Uri.EscapeDataString(id), new { name, rules, baseVersion }, token);
    public static Task DeleteAsync(BellApi api, string id, long baseVersion, CancellationToken token = default) => api.DeleteAsync("/api/job-titles/" + Uri.EscapeDataString(id) + "?baseVersion=" + baseVersion, token);
    // "" = none.
    public static Task<JsonElement> AssignAsync(BellApi api, string botId, string jobTitleId, CancellationToken token = default) => api.WriteAsync<JsonElement>(HttpMethod.Put, new ChatTarget(botId, false).Path + "/job-title", new { jobTitleId }, token);
}
