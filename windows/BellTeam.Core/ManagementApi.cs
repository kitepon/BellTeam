namespace BellTeam.Core;

public sealed class ManagementApi(BellApi api)
{
    public BellApi Api { get; } = api;
    public Task<BotSettingsResponse> GetBotAsync(string id, CancellationToken token = default) => Api.GetAsync<BotSettingsResponse>(new ChatTarget(id, false).Path, token);
    // createFolder (members S5) rides on this one save only (the server never stores it), so it joins the body and not `changes`, which the read-back compares.
    public Task<BotSettingsResponse> SaveBotAsync(string id, Dictionary<string, object?> changes, CancellationToken token = default, bool createFolder = false)
        => Api.WriteAsync<BotSettingsResponse>(HttpMethod.Patch, new ChatTarget(id, false).Path, createFolder ? new Dictionary<string, object?>(changes) { ["createFolder"] = true } : changes, token);
    // a480 (members/profiles.md): the pin is the one field; an already pinned member stays where it is.
    public Task<BotSettingsResponse> SetPinnedAsync(string id, bool pinned, CancellationToken token = default) => SaveBotAsync(id, new() { ["pinned"] = pinned }, token);
    public async Task<AvatarProfile> GetAvatarProfileAsync(string id, CancellationToken token = default) => (await Api.GetAsync<AvatarProfileResponse>(new ChatTarget(id, false).Path, token)).Bot;
    public async Task<AvatarSaveResult> SaveAvatarAsync(string id, AvatarVariant variant, AvatarSelection selection, CancellationToken token = default)
    {
        try { await Api.WriteAsync<System.Text.Json.JsonElement>(HttpMethod.Patch, new ChatTarget(id, false).Path, AvatarWire.Body(variant, selection), token); return new(AvatarSaveOutcome.Saved); }
        catch (Exception error) when (AvatarWire.IsConnectionLoss(error, token)) { return await ConfirmAvatarAsync(id, variant, selection, token); }
    }
    // Clearing is idempotent (the three fields of one variant emptied, crop null), so it needs no read-back.
    public Task ClearAvatarAsync(string id, AvatarVariant variant, CancellationToken token = default)
        => Api.WriteAsync<System.Text.Json.JsonElement>(HttpMethod.Patch, new ChatTarget(id, false).Path, BotImageFields.Cleared(variant).Wire, token);
    // A read only: compares what the server holds with the selection. A failed read is "unconfirmed", never a reason to send again.
    public async Task<AvatarSaveResult> ConfirmAvatarAsync(string id, AvatarVariant variant, AvatarSelection selection, CancellationToken token = default)
    {
        try { return new((await GetAvatarProfileAsync(id, token)).Matches(variant, selection) ? AvatarSaveOutcome.Confirmed : AvatarSaveOutcome.Different); }
        catch (BellApiException error) when (error.RequiresLogin) { throw; }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch (Exception error) { return new(AvatarSaveOutcome.Unconfirmed, error); }
    }
    // POST /api/bots (src/members/profiles-http.mjs:63, BotRegistry.create). Like the Mac body, the image fields are present only for a variant that was chosen or reset.
    public Task<BotSettingsResponse> CreateBotAsync(BotSettings settings, params BotImageFields[] images) => CreateBotAsync(settings, images, default);
    public Task<BotSettingsResponse> CreateBotAsync(BotSettings settings, BotImageFields[] images, CancellationToken token, bool createFolder = false)
    {
        var body = settings.Normalized.Fields(); body.Remove("avatar");
        if (createFolder) body["createFolder"] = true;
        foreach (var image in images) foreach (var field in image.Wire) body[field.Key] = field.Value;
        return Api.PostAsync<BotSettingsResponse>("/api/bots", body, token);
    }
    // DELETE /api/bots/{id}: 202 is an acceptance only (src/members/deletion.mjs:25). It is sent once; the outcome is read from the list afterwards.
    public Task DeleteBotAsync(string id, CancellationToken token = default) => Api.DeleteAsync(new ChatTarget(id, false).Path, token);
    // The server answers 200 only after the new seat is up (a remote seat takes tens of seconds), so this one request waits 180 s (Mac restartConversation); it is never sent again.
    public static readonly TimeSpan RestartTimeout = TimeSpan.FromSeconds(180);
    public Task<System.Text.Json.JsonElement> RestartBotAsync(string id, CancellationToken token = default) => Api.PostAsync<System.Text.Json.JsonElement>(new ChatTarget(id, false).Path + "/restart", new { }, token, RestartTimeout);
    public async Task<bool> ConfirmBotAsync(string id, Dictionary<string, object?> changes, CancellationToken token = default) => (await GetBotAsync(id, token)).Bot.Matches(changes);
    public async Task<Room> CreateRoomAsync(RoomSettings settings, CancellationToken token = default) => (await Api.PostAsync<RoomResponse>("/api/rooms", settings with { Purpose = TextContent.Normalize(settings.Purpose) }, token)).Room;
    public async Task<Room> UpdateRoomAsync(string id, Dictionary<string, object?> changes, CancellationToken token = default) => (await Api.WriteAsync<RoomResponse>(HttpMethod.Patch, new ChatTarget(id, true).Path, changes, token)).Room;
    public Task<Room> SetRoomPinnedAsync(string id, bool pinned, CancellationToken token = default) => UpdateRoomAsync(id, new() { ["pinned"] = pinned }, token);
    public Task DeleteRoomAsync(string id, CancellationToken token = default) => Api.DeleteAsync(new ChatTarget(id, true).Path, token);
}
