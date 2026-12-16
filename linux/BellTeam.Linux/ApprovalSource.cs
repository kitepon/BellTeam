using BellTeam.Core;
using Kitepon.ApprovalBox.Client;

namespace BellTeam.Linux;

/// <summary>A file held on the Approval Box side for the answer being written (api.md answer drafts).</summary>
internal sealed record DraftFile(string Id, string Name);

/// <summary>
/// The one thing the 決裁箱 screen reads and answers through (client-v0.5.md 5.1): the decisions as the screen draws them, the connection state, answer, hold, the bytes of an attachment, retry.
/// <see cref="ClientApprovalSource"/> stands behind it on the real app; the screen never names a route (/v1 or the peer channel is the component's own switch).
/// </summary>
internal interface IApprovalSource
{
    /// <summary>The open list and the recent answered/cancelled ones; each already carries its origin (links are joined by the hub).</summary>
    IReadOnlyList<ViewDecision> Decisions { get; }
    ClientState State { get; }
    /// <summary>The list or the state changed (any thread).</summary>
    event Action? Changed;
    /// <summary>version = the version of the decision the person is looking at (a newer one answers Conflict).</summary>
    Task<AnswerResult> AnswerAsync(string decisionId, string? optionId, string? text, long version);
    /// <summary>option, comment and files in one answer (api.md): any of them, at least one. A source without files answers as before.</summary>
    Task<AnswerResult> AnswerAsync(string decisionId, string? optionId, string? text, long version, IReadOnlyList<string>? attachmentIds) => AnswerAsync(decisionId, optionId, text, version);
    /// <summary>Puts a file on the answer draft held by the Approval Box: the file, or the refusal as an ack ("refused:too_large", "refused:unsupported_type", "unknown", "gone", "no_session").</summary>
    Task<(DraftFile? File, string Ack)> UploadDraftAsync(string decisionId, string name, string contentType, byte[] data) => Task.FromResult<(DraftFile?, string)>((null, "no_session"));
    Task<string> DeleteDraftAsync(string decisionId, string attachmentId) => Task.FromResult("no_session");
    Task<AnswerResult> HoldAsync(string decisionId, bool held);
    /// <summary>A secret card (input_mode "secret", api.md v0.56) takes no option: it is answered by AnswerSecretAsync only.</summary>
    bool IsSecret(string decisionId) => false;
    /// <summary>The typed value, or null to decline. The host clears its field right after the call; nothing here keeps the text.</summary>
    Task<AnswerResult> AnswerSecretAsync(string decisionId, string? secret, long version) => Task.FromResult<AnswerResult>(new AnswerResult.Refused("secret_unsupported"));
    /// <summary>「今すぐ試す」 / 「確かめ直す」: reads the switch again and tries the waiting attempt now (never a second copy of it).</summary>
    void Refresh();
    Task<byte[]?> AttachmentAsync(string decisionId, string attachmentId);

    // The child join (child-join.md, "The port"): requestJoin / cancelJoin / leave of the Approval Box client component. null = this adapter has no child join (the window keeps its sign-in note); the screen is drawn only when it is set.
    ChildJoinState? Join => null;
    /// <summary>provider "apple" | "google" (the component's requestJoin(provider), child-join.md): the button the person pressed.</summary>
    void RequestJoin(string provider) { }
    void CancelJoin() { }
    Func<CancellationToken, Task<string>>? BoundCode => null;
    Task LeaveAsync() => Task.CompletedTask;
}

/// <summary>The component's joinState (child-join.md): NotJoined, SigningIn (notJoined while the browser sign-in of requestJoin runs), Waiting (waitingForParent: the library's join link and its expiry), Failed (a refusal or library failure; the library's code picks the sentence, only other_account has its own, and is never shown), Joined.
/// Removed = notJoined(removed): the parent took this device off, shown above the not-joined screen, which starts clean.</summary>
internal enum JoinPhase { NotJoined, SigningIn, Waiting, Failed, Joined }   // SigningIn = signingIn(provider)
internal sealed record ChildJoinState(JoinPhase Phase, string? QrLink = null, DateTimeOffset? ExpiresAt = null, bool Removed = false, string? Code = null, string? JoinCode = null, string? Words = null);

/// <summary>Kitepon.ApprovalBox.Client (the .NET form of the Approval Box client component) behind the port; the origin rule is BellTeam's own and stays here.</summary>
internal sealed class ClientApprovalSource(ApprovalBoxClient client, Func<IReadOnlyList<(string Id, string Name)>> roster) : IApprovalSource
{
    public IReadOnlyList<ViewDecision> Decisions { get { var lists = client.Decisions; return [.. lists.Open.Concat(lists.Closed).Select(item => DecisionView.Of(item, roster()))]; } }
    public ClientState State => client.State;
    public event Action? Changed { add => client.Changed += value; remove => client.Changed -= value; }
    public Task<AnswerResult> AnswerAsync(string decisionId, string? optionId, string? text, long version) => client.AnswerAsync(decisionId, optionId, text, version);
    public Task<AnswerResult> AnswerAsync(string decisionId, string? optionId, string? text, long version, IReadOnlyList<string>? attachmentIds)
        => attachmentIds is { Count: > 0 } ? client.AnswerAsync(decisionId, optionId, text, version, attachmentIds) : client.AnswerAsync(decisionId, optionId, text, version);
    public async Task<(DraftFile? File, string Ack)> UploadDraftAsync(string decisionId, string name, string contentType, byte[] data) => await client.UploadDraftAttachmentAsync(decisionId, name, contentType, data) switch
    {
        AttachmentUploadResult.Uploaded { Attachment: var a } => (new DraftFile(a.Id, a.Name), "ok"),
        AttachmentUploadResult.Unknown => (null, "unknown"),
        AttachmentUploadResult.Refused { Code: var code } => (null, "refused:" + code),
        AttachmentUploadResult.Gone => (null, "gone"),
        AttachmentUploadResult.NoSession => (null, "no_session"),
        _ => (null, "failed")
    };
    public async Task<string> DeleteDraftAsync(string decisionId, string attachmentId) => await client.DeleteDraftAttachmentAsync(decisionId, attachmentId) switch
    {
        AttachmentDeleteResult.Deleted => "ok",
        AttachmentDeleteResult.Conflict => "refused:conflict",
        AttachmentDeleteResult.Unknown => "unknown",
        AttachmentDeleteResult.Refused { Code: var code } => "refused:" + code,
        AttachmentDeleteResult.Gone => "gone",
        AttachmentDeleteResult.NoSession => "no_session",
        _ => "failed"
    };
    private Decision? Find(string id) { var lists = client.Decisions; return lists.Open.Concat(lists.Closed).FirstOrDefault(d => d.Id == id); }
    public bool IsSecret(string decisionId) => Find(decisionId)?.IsSecret == true;
    public Task<AnswerResult> AnswerSecretAsync(string decisionId, string? secret, long version) => Find(decisionId) switch
    {
        null => Task.FromResult<AnswerResult>(new AnswerResult.Gone()),
        { } current when current.Version != version => Task.FromResult<AnswerResult>(new AnswerResult.Conflict(current)),
        { } current => client.AnswerSecretAsync(current, secret)
    };
    public Task<AnswerResult> HoldAsync(string decisionId, bool held) => held ? client.HoldAsync(decisionId) : client.UnholdAsync(decisionId);
    public void Refresh() => client.RetryNow();
    public Task<byte[]?> AttachmentAsync(string decisionId, string attachmentId) => client.AttachmentAsync(decisionId, attachmentId);

    // The child join: the component's joinState drawn as the port's ChildJoinState (child-join.md); the screen's actions are the component's requestJoin / cancelJoin / leave.
    public ChildJoinState? Join => client.JoinState switch
    {
        { Status: JoinStatus.SigningIn } => new(JoinPhase.SigningIn),
        { Status: JoinStatus.WaitingForParent } wait => new(JoinPhase.Waiting, wait.QrLink, wait.ExpiresAt, JoinCode: wait.Code),
        { Status: JoinStatus.Joined } => new(JoinPhase.Joined),
        { Status: JoinStatus.Failed } failed => new(JoinPhase.Failed, Code: failed.Reason, Words: failed.Words),
        var other => new(JoinPhase.NotJoined, Removed: other.Reason == "removed"),
    };
    public void RequestJoin(string provider) => client.RequestJoin(provider);
    public void CancelJoin() => client.CancelJoin();
    public Func<CancellationToken, Task<string>> BoundCode => client.BoundCodeAsync;
    public Task LeaveAsync() => client.LeaveAsync();
}
