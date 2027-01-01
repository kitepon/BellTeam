using System.Text.Json.Serialization;

namespace BellTeam.Core;

public sealed record HarnessAuthenticationOption(string Id, string Name, int Members, string? StartWarning, bool? ReloginSupported = null, HarnessCliInstall? Install = null, HarnessLogin? Login = null, bool? Removable = null, string? StartTerms = null)
{
    /// <summary>The Gemini Web row (harness-accounts gw06b/c/e) carries its state inline: no CLI, no per-id route, no login screen.</summary>
    public bool Inline => Login is not null;
    public string UsageText => Members > 0 ? CoreStrings.HarnessAccounts_SeatsCount_1(Members) : CoreStrings.HarnessAuthenticationApi_UsageText_2;
    public bool NeedsStartConfirmation(AuthenticationState? auth) => ReloginSupported != false && !string.IsNullOrEmpty(StartWarning) && auth?.Status != "blocked";
}
public sealed record HarnessLogin(string State, string? Notice = null);
public sealed record HarnessAuthenticationsResponse { public required HarnessAuthenticationOption[] Harnesses { get; init; } }
// Slot and account_label are sent for Claude by servers with accounts (harness-accounts contract); absent otherwise.
// terminalId/reloginSupported answer a request made with ?terminalId= (the remote terminal's own CLI login); absent otherwise.
public sealed record HarnessAuthenticationResponse { public required string Harness { get; init; } public string? Slot { get; init; } public string? TerminalId { get; init; } public bool? ReloginSupported { get; init; } [JsonPropertyName("account_label")] public string? AccountLabel { get; init; } public AuthenticationState? Auth { get; init; }
    // A server with the unified auth (usage u6/u7) sends removable on every snapshot and its own startWarning (null when relogin is non-destructive); an older one sends neither.
    public bool? Removable { get; init; } public string? StartWarning { get; init; }
    // opencode-seat.md "Google's data terms come first": shown before every start, which then says terms_shown.
    public string? StartTerms { get; init; } }
public sealed class HarnessAuthenticationApi(BellApi api)
{
    public Task<HarnessAuthenticationsResponse> ListAsync(CancellationToken token = default, string? terminalId = null) => api.GetAsync<HarnessAuthenticationsResponse>("/api/harness-auth" + (terminalId is null ? "" : "?terminalId=" + Uri.EscapeDataString(terminalId)), token);
    // slot: "2nd" selects the second Claude login through ?slot=; null or "1st" sends the request exactly as before (no slot means 1st). The body never carries the slot.
    // terminalId: the registered remote terminal whose own CLI login the request is about (Owner only; never together with slot).
    public Task<HarnessAuthenticationResponse> StatusAsync(string harness, CancellationToken token = default, string? slot = null, string? terminalId = null) => api.GetAsync<HarnessAuthenticationResponse>(Path(harness, slot, "", terminalId), token);
    public Task<HarnessAuthenticationResponse> StartAsync(string harness, CancellationToken token = default, string? slot = null, string? terminalId = null, bool termsShown = false) => WriteAsync(harness, "start", termsShown ? new { terms_shown = true } : new { }, token, slot, terminalId);
    public Task<HarnessAuthenticationResponse> CancelAsync(string harness, CancellationToken token = default, string? slot = null, string? terminalId = null) => WriteAsync(harness, "cancel", new { }, token, slot, terminalId);
    // sessionId + submit: the live-terminal form; without them the older raw form.
    public Task<HarnessAuthenticationResponse> InputAsync(string harness, string? text, string? key, CancellationToken token = default, string? slot = null, string? terminalId = null, string? sessionId = null, bool submit = false)
        => WriteAsync(harness, "input", AuthenticationInput.Body(text, key, sessionId, submit), token, slot, terminalId);
    // Signs the AI out (Aiterm logout); offered only where the snapshot says removable.
    public Task<HarnessAuthenticationResponse> RemoveAsync(string harness, CancellationToken token = default, string? slot = null, string? terminalId = null) => WriteAsync(harness, "remove", new { }, token, slot, terminalId);
    public Task<HarnessAuthenticationResponse> RespondAsync(string harness, AuthenticationUi ui, object response, CancellationToken token = default, string? slot = null, string? terminalId = null)
        => WriteAsync(harness, "input", new { binding = ui.Binding, prompt_digest = ui.PromptDigest, response }, token, slot, terminalId);
    // a451: GET reads the install state (poll while Busy); POST presses 最新版を入れる (owner only, the same press is the update) and returns the same object.
    public Task<HarnessCliInstallResponse> InstallStatusAsync(string harness, CancellationToken token = default) => api.GetAsync<HarnessCliInstallResponse>(Path(harness, null, "install"), token);
    public Task<HarnessCliInstallResponse> InstallAsync(string harness, CancellationToken token = default) => api.PostAsync<HarnessCliInstallResponse>(Path(harness, null, "install"), new { }, token);
    private static string Path(string harness, string? slot, string action = "", string? terminalId = null) => "/api/harness-auth/" + Uri.EscapeDataString(harness) + (action.Length == 0 ? "" : "/" + action) + (terminalId is not null ? "?terminalId=" + Uri.EscapeDataString(terminalId) : slot is null or "1st" ? "" : "?slot=" + Uri.EscapeDataString(slot));
    private async Task<HarnessAuthenticationResponse> WriteAsync(string harness, string action, object body, CancellationToken token, string? slot, string? terminalId)
    {
        if (action != "input") return await api.PostAsync<HarnessAuthenticationResponse>(Path(harness, slot, action, terminalId), body, token);
        try { return await api.PostAsync<HarnessAuthenticationResponse>(Path(harness, slot, action, terminalId), body, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        // A terminal refusal (409/503, its own code and localized message) is the answer the screen shows; the generic line would hide it.
        catch (BellApiException refusal) when (terminalId is not null && refusal.Code?.StartsWith("HARNESS_AUTH_", StringComparison.Ordinal) == true) { throw; }
        catch (Exception error) { throw new BellApiException(CoreStrings.HarnessAuthenticationApi_WriteAsync_1, (error as BellApiException)?.Status); }
    }
}
