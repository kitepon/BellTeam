using System.Text.Json.Serialization;

namespace BellTeam.Core;

public sealed record HarnessOption(string Id, string Name, HarnessCliInstall? Install = null);
public sealed record AuthenticationState
{
    public required string Status { get; init; }
    public string? Url { get; init; }
    [JsonPropertyName("user_code")] public string? UserCode { get; init; }
    [JsonPropertyName("input_required")] public bool InputRequired { get; init; }
    public string? Message { get; init; }
    [JsonPropertyName("auth_ui")] public AuthenticationUi? AuthUi { get; init; }
    // Live-PTY login (usage u4): the id every typed input is bound to, and the redacted screen of the official CLI. Null from a server without the seam: auth_ui stays the whole UI then.
    [JsonPropertyName("session_id")] public string? SessionId { get; init; }
    public AuthenticationTerminal? Terminal { get; init; }
    // The server keeps "blocked" for a slot with no login yet while its official login is open (requests-and-auth.md, same as web/auth-flow.js).
    public bool InProgress => Status == "waiting" || Status == "blocked" && (!string.IsNullOrEmpty(SessionId) || AuthUi?.Binding is not null || Terminal is { Alive: true });
    public bool CanType => InProgress && Terminal is { Alive: true } && !string.IsNullOrEmpty(SessionId);
}
// aiterm.agent-auth-result.v1 terminal: Aiterm strips control codes and masks printed secrets before BellTeam sees the screen; seq grows on every screen change.
public sealed record AuthenticationTerminal(string Screen = "", int Cols = 0, int Rows = 0, int Seq = 0, bool Alive = false, bool Redacted = false)
{
    public static readonly string[] Keys = ["Enter", "Up", "Down", "Left", "Right", "Escape", "Tab", "Backspace", "Ctrl+C", "Space"];
}
// The one body of POST .../input: {session_id, text, submit?} or {session_id, key}. Without a session id it is the older raw form ({text} / {key}).
public static class AuthenticationInput
{
    public static Dictionary<string, object> Body(string? text, string? key, string? sessionId = null, bool submit = false)
    {
        var body = new Dictionary<string, object>();
        if (sessionId is not null) body["session_id"] = sessionId;
        if (text is null) body["key"] = key!; else { body["text"] = text; if (submit) body["submit"] = true; }
        return body;
    }
}
// The server (src/auth-ui.mjs bindingKeys) accepts a reply only with all nine keys echoed back unchanged, like the Mac AuthenticationBinding.
public sealed record AuthenticationBinding(
    [property: JsonPropertyName("session_id")] string SessionId,
    [property: JsonPropertyName("launch_id")] string? LaunchId,
    [property: JsonPropertyName("metadata_identity")] string MetadataIdentity,
    [property: JsonPropertyName("native_id")] string NativeId,
    [property: JsonPropertyName("pane_id")] string PaneId,
    [property: JsonPropertyName("server_pid")] long ServerPid,
    [property: JsonPropertyName("server_started")] string ServerStarted,
    [property: JsonPropertyName("pane_pid")] long PanePid,
    [property: JsonPropertyName("pane_started")] string PaneStarted);
public sealed record AuthenticationChoice(string Id, string Label);
public sealed record AuthenticationUi
{
    public string? Schema { get; init; }
    public string? Stage { get; init; }
    public string? Title { get; init; }
    public string? Message { get; init; }
    public string? Url { get; init; }
    [JsonPropertyName("user_code")] public string? UserCode { get; init; }
    public string? Input { get; init; }
    [JsonPropertyName("prompt_digest")] public string? PromptDigest { get; init; }
    public AuthenticationBinding? Binding { get; init; }
    public AuthenticationChoice[] Choices { get; init; } = [];
    // Mac AuthenticationUI.officialURL / canRespond: onboarding only offers what the observed stage can actually accept.
    [JsonIgnore] public Uri? OfficialUrl => Uri.TryCreate(Url, UriKind.Absolute, out var uri) && uri.Scheme == "https" && uri.Host.Length != 0 && uri.UserInfo.Length == 0 ? uri : null;
    [JsonIgnore] public bool CanReply => CanRespond && (Stage, Input) switch { ("paste_code", "authorization_code") => OfficialUrl is not null, ("select", "choice") => (Choices ?? []).Length != 0, _ => false };
    [JsonIgnore] public bool CanRespond => Schema == "aiterm.auth-ui.v1" && Binding is not null && !string.IsNullOrEmpty(PromptDigest);
    public bool Equals(AuthenticationUi? other) => other is not null && Schema == other.Schema && Stage == other.Stage
        && Title == other.Title && Message == other.Message && Url == other.Url && UserCode == other.UserCode
        && Input == other.Input && PromptDigest == other.PromptDigest && Binding == other.Binding
        && (Choices ?? []).SequenceEqual(other.Choices ?? []);
    public override int GetHashCode() => HashCode.Combine(Schema, Stage, PromptDigest, Binding);
}
public sealed record SetupState
{
    public required string Phase { get; init; }
    public string? Harness { get; init; }
    public required HarnessOption[] Harnesses { get; init; }
    public string? GuideBotId { get; init; }
    public required bool Complete { get; init; }
    public AuthenticationState? Auth { get; init; }
    // usage/opencode-setup.md: the terms of the trial sign-in, which never starts by itself.
    public string? StartTerms { get; init; }
    // The two ways (API key, agree and start) stand while nothing is running.
    public bool OffersTerms => !string.IsNullOrEmpty(StartTerms) && Auth is { Status: "blocked" or "failed", InProgress: false };
    // The chosen AI's install state (a451); null from a server that does not report it.
    public HarnessCliInstall? Install { get; init; }
}
public sealed class SetupApi(BellApi api)
{
    public Task<SetupState> StatusAsync(CancellationToken token = default) => api.GetAsync<SetupState>("/api/setup", token);
    // The server writes the seeded Guide Bot in this request's language, so it is named even when the OS language is followed (F5).
    public Task<SetupState> SelectAsync(string harness, CancellationToken token = default) => api.PostInUiLanguageAsync<SetupState>("/api/setup/harness", new { harness }, token);
    // The other way: the API key. While it is on, the setup snapshot answers authenticated.
    public async Task<SetupState> SaveOpenCodeKeyAsync(string key, CancellationToken token = default)
    {
        await new PlanningApi(api).SaveFeatureAsync("openCodeCredit", true, new() { ["apiKey"] = key }, token);
        return await StatusAsync(token);
    }
    public Task<SetupState> AgreeAndStartSignInAsync(CancellationToken token = default) => PostAsync("/api/setup/auth/start", new { terms_shown = true }, token);
    public Task<SetupState> InputAsync(string? text, string? key, CancellationToken token = default, string? sessionId = null, bool submit = false) => PostAsync("/api/setup/auth/input", AuthenticationInput.Body(text, key, sessionId, submit), token);
    public Task<SetupState> RespondAsync(AuthenticationUi ui, object response, CancellationToken token = default)
        => PostAsync("/api/setup/auth/input", new { binding = ui.Binding, prompt_digest = ui.PromptDigest, response }, token);
    // The server mounts onboarding at /api/setup (harness-cli.md calls the module "onboarding"); one constant for the path.
    public const string InstallPath = "/api/setup/install";
    public Task<SetupState> InstallAsync(CancellationToken token = default) => api.PostAsync<SetupState>(InstallPath, new { }, token);
    public Task<SetupState> StartAsync(CancellationToken token = default) => api.PostAsync<SetupState>("/api/setup/start", new { }, token);
    private async Task<SetupState> PostAsync(string path, object body, CancellationToken token)
    {
        try { return await api.PostAsync<SetupState>(path, body, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch (Exception error) { throw new BellApiException(CoreStrings.HarnessAuthenticationApi_WriteAsync_1, (error as BellApiException)?.Status); }
    }
}
