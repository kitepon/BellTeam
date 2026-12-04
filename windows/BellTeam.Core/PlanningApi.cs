using System.Net.Http;
using System.Text.Json;

namespace BellTeam.Core;

public sealed class PlanningApi(BellApi api)
{
    public Task<SchedulesResponse> SchedulesAsync(ChatTarget target, CancellationToken token = default) => api.GetAsync<SchedulesResponse>(target.Path + "/schedules", token);
    public async Task<ScheduleSource[]> AllSchedulesAsync(IEnumerable<(ChatTarget Target, string Name)> owners, CancellationToken token = default)
    {
        try
        {
            var response = await api.GetAsync<AllSchedulesResponse>("/api/schedules", token);
            if (response.Sources is null || response.Sources.Any(source => source is null || source.Kind is not ("bot" or "room") || string.IsNullOrEmpty(source.Id) || source.Name is null || source.Schedules is null))
                throw new BellApiException(CoreStrings.PlanningApi_AllSchedulesAsync_1);
            // room-v2: a room has no schedules of its own; the server lists its rooms with none.
            return response.Sources.Where(source => source.Kind == "bot").ToArray();
        }
        catch (BellApiException error) when (error.Status == System.Net.HttpStatusCode.NotFound)
        {
            return await Task.WhenAll(owners.Where(owner => !owner.Target.IsRoom).Select(async owner => new ScheduleSource { Kind = "bot", Id = owner.Target.Id, Name = owner.Name, Schedules = (await SchedulesAsync(owner.Target, token)).Schedules }));
        }
    }
    public Task<ScheduleResponse> SaveScheduleAsync(ChatTarget target, string? id, Dictionary<string, object?> body, CancellationToken token = default)
        => api.WriteAsync<ScheduleResponse>(id is null ? HttpMethod.Post : HttpMethod.Put, target.Path + "/schedules" + (id is null ? "" : "/" + Uri.EscapeDataString(id)), body, token);
    public Task DeleteScheduleAsync(ScheduledEntry entry, CancellationToken token = default) => api.DeleteAsync(entry.Path, token);
    public Task<JsonElement> RunScheduleAsync(ScheduledEntry entry, CancellationToken token = default) => api.PostAsync<JsonElement>(entry.Path + "/run", new { }, token);
    public async Task<BackgroundAgentRecord?> BackgroundAgentAsync(CancellationToken token = default) => BackgroundAgentRecord.Read(await api.GetAsync<JsonElement>("/api/settings", token));
    public async Task<BackgroundAgentRecord> SaveBackgroundAgentAsync(BackgroundAgentRecord current, BackgroundAgentSelection draft, CancellationToken token = default)
        => (await api.WriteAsync<BackgroundAgentResponse>(HttpMethod.Patch, "/api/settings/backgroundAgent", current.UpdateBody(draft), token)).BackgroundAgent;
    public Task<AiControlResponse> AiControlAsync(CancellationToken token = default) => api.GetAsync<AiControlResponse>("/api/ai-control", token);
    public Task<AiControlResponse> SetAiControlAsync(bool paused, CancellationToken token = default) => api.WriteAsync<AiControlResponse>(HttpMethod.Patch, "/api/ai-control", AiControl.Body(paused), token);
    public Task<OwnerResponse> OwnerAsync(CancellationToken token = default) => api.GetAsync<OwnerResponse>("/api/owner", token);
    public Task<OwnerResponse> SaveOwnerAsync(Dictionary<string, object?> changes, CancellationToken token = default) => api.WriteAsync<OwnerResponse>(HttpMethod.Patch, "/api/owner", changes, token);
    // a529x: the devices of the user's server (home part sessions) and ending one at once; the app's own row is the sign-out.
    public async Task<HomeSessionEntry[]> HomeSessionsAsync(CancellationToken token = default) => (await api.GetAsync<HomeSessionList>("/api/home/sessions", token)).Sessions;
    public Task EndHomeSessionAsync(string id, CancellationToken token = default) => api.DeleteAsync("/api/home/sessions/" + Uri.EscapeDataString(id), token);
    public Task<UserRulesResponse> RulesAsync(CancellationToken token = default) => api.GetAsync<UserRulesResponse>("/api/user-rules", token);
    public Task<UserRulesResponse> SaveRulesAsync(string text, CancellationToken token = default) => api.WriteAsync<UserRulesResponse>(HttpMethod.Put, "/api/user-rules", new { text = TextContent.Normalize(text) }, token);
    public async Task<FeatureSetting[]> FeaturesAsync(CancellationToken token = default)
    {
        try { return (await api.GetAsync<JsonElement>("/api/settings", token)).GetProperty("settings").EnumerateArray().Select(FeatureSetting.Read).ToArray(); }
        catch (Exception) { throw new BellApiException(CoreStrings.PlanningApi_FeaturesAsync_1); }
    }
    public async Task<FeatureSetting> SaveFeatureAsync(string id, bool? enabled, Dictionary<string, string> values, CancellationToken token = default)
    {
        try
        {
            var body = new Dictionary<string, object?> { ["values"] = values };
            if (enabled is not null) body["enabled"] = enabled.Value;
            var result = await api.WriteAsync<JsonElement>(HttpMethod.Patch, "/api/settings/" + Uri.EscapeDataString(id), body, token);
            return FeatureSetting.Read(result.GetProperty("setting"));
        }
        catch (Exception) { throw new BellApiException(CoreStrings.PlanningApi_SaveFeatureAsync_1); }
    }
}
