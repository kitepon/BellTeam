using System.Text.Json.Nodes;
using System.Text.Json;
using System.Collections.ObjectModel;
using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.IO;

namespace BellTeam.Core;

public sealed record ConversationEntry(ChatTarget Target, string Name, string Subtitle, DateTimeOffset RecentAt, Bot? Bot, Room? Room, string? Origin = null, bool Working = false, SeatApproval? SeatApproval = null, Bot? FallbackBot = null)
{
    // The amber badge on a member's row while one of its seats waits on a tool approval (seat-approval-clients); null for a room and for a member with none.
    public string? SeatApprovalBadge => SeatApproval is null ? null : SeatApprovalText.Badge;
    public string Group => Target.IsRoom ? CoreStrings.Workspace_Group_1 : CoreStrings.MessageNotification_FromRecent_5;
    public string Initial => Name.Length == 0 ? "?" : System.Globalization.StringInfo.GetNextTextElement(Name);
    public string Presence => Bot is { Online: true } ? "●" : "";
    public bool FastMode => Bot?.FastMode == true;
    public bool IsMember => Bot is not null;
    public bool Pinned => Bot?.PinnedAt is not null || Room?.Pinned == true;
    public DateTimeOffset? PinnedTime => Bot?.PinnedAt ?? Room?.PinnedTime;
    // False for a room of an older server, which has no room pinning.
    public bool CanPin => Bot is not null || Room?.Pinned is not null;
    // A room is online when any of its members is; a member reads Bot.Online.
    public bool RoomOnline { get; init; }
    private bool Online => Bot?.Online ?? RoomOnline;
    internal ConversationEntry With((bool Working, bool Online) presence) => this with { Working = presence.Working, RoomOnline = presence.Online };
    // UI Automation names a list item by this, not by DisplayMemberPath.
    public override string ToString() => Name;
    public string PinBadge => Pinned ? "  📌" : "";
    public string PinMenuText => Pinned ? CoreStrings.Workspace_PinMenuText_1 : CoreStrings.Workspace_PinMenuText_2;
    // The red line under a member's summary and on top of its conversation; null for a room and for a member with no notice.
    public string? SeatLaunchLine => Bot?.SeatLaunch?.Line;
    // The terminal and AI whose login the notice asks for (opens that terminal's AI authentication); null for any other notice.
    public (string TerminalId, string Harness)? SeatLaunchLogin => Bot is { SeatLaunch: { LoginRequired: true, TerminalId: { Length: > 0 } terminalId }, Harness: { Length: > 0 } harness } ? (terminalId, harness) : null;
    public string? CloneBadge => CloneCount.Badge(Bot?.ActiveCloneCount ?? 0);
    public string PreviewText => TextContent.Normalize(Subtitle).Replace('\n', ' ');
    // Mac BotPresenceDot: red (pulsing in the row template) while working, mint when online, the line colour when offline; each app maps the tone to its colour.
    public PresenceTone PresenceTone => Working ? PresenceTone.Working : Online ? PresenceTone.Online : PresenceTone.Offline;
    public string PresenceLabel => Working ? CoreStrings.Workspace_PresenceLabel_1 : Online ? CoreStrings.Workspace_PresenceLabel_2 : CoreStrings.Workspace_PresenceLabel_3;
    public string FastModeBadge => FastMode ? CoreStrings.Workspace_FastModeBadge_1 : "";
    // The independent large image (Mac avatar-large); null while the large slot shows the small image.
    public string? LargeAvatarUrl => Origin is not null && Bot is { UsesSmallImage: false } bot ? Origin + $"api/bots/{Uri.EscapeDataString(Target.Id)}/avatar-large?v={bot.AvatarLargeVersion}" : null;
    // A room with no avatar of its own shows its default member's (display only; FallbackBot is set by Workspace for such rooms).
    public string? AvatarUrl
    {
        get
        {
            var (kind, id, version) = Bot?.AvatarVersion is { } own ? ("bots", Target.Id, own)
                : Room?.AvatarVersion is { Length: > 0 } roomVersion ? ("rooms", Target.Id, roomVersion)
                : FallbackBot is { } fallback ? ("bots", fallback.Id, fallback.AvatarVersion) : ("", "", "");
            return Origin is null || version.Length == 0 ? null : Origin + $"api/{kind}/{Uri.EscapeDataString(id)}/avatar?v={version}";
        }
    }
}

public enum PresenceTone { Working, Online, Offline }

// F49: a refresh keeps the row instance when nothing the row can show has changed. Record equality, except the two arrays (compared by content).
internal static class SidebarRows
{
    public static bool Same(ConversationEntry a, ConversationEntry b) =>
        a with { Bot = b.Bot, Room = b.Room, SeatApproval = b.SeatApproval } == b && Same(a.Bot, b.Bot) && Same(a.Room, b.Room) && Same(a.SeatApproval, b.SeatApproval);
    private static bool Same(Bot? a, Bot? b) => a is null || b is null ? a is null && b is null : a with { Clones = b.Clones } == b && (a.Clones ?? []).SequenceEqual(b.Clones ?? []);
    private static bool Same(Room? a, Room? b) => a is null || b is null ? a is null && b is null : a with { MemberIds = b.MemberIds } == b && a.MemberIds.SequenceEqual(b.MemberIds);
    private static bool Same(SeatApproval? a, SeatApproval? b) => a is null || b is null ? a is null && b is null : a with { Choices = b.Choices } == b && (a.Choices ?? []).SequenceEqual(b.Choices ?? []);
}

// The image work an app supplies to Workspace: decoding, reading a file and encoding a pasted image to PNG.
public interface IImageCodec<TImage>
{
    Task<TImage> DecodeAsync(byte[] bytes);
    // Preview is null for a file that is not an image.
    Task<(ImageAttachment Data, TImage? Preview)> ReadAsync(string path);
    // A pasted image: its PNG bytes and a preview the draft may keep after the clipboard changes.
    (byte[] Png, TImage Preview) Pasted(TImage image);
}

// Refused here on this device, so nothing was sent: never reported as an unconfirmed result.
public sealed class AiNotAllowedException() : Exception(LocalFormText.AiRefused);

public class Workspace<TImage> : INotifyPropertyChanged, IDisposable
{
    private readonly IImageCodec<TImage> codec;
    // Runs the action after the first page's message cards have rendered (WPF ContextIdle); Opening must stay true until then.
    private readonly Action<Action> afterFirstRender;
    private readonly Func<Uri, BellApi> apiFactory;
    private readonly Func<Uri, Task>? prepareConnection;
    private readonly Func<int, CancellationToken, Task> retryDelay;
    // retryDelay waits before automatic attempt number n (0, 1, 2...); tests replace it so no real backoff is waited.
    public Workspace(IImageCodec<TImage> codec, Action<Action> afterFirstRender, Func<Uri, BellApi>? apiFactory = null, Func<Uri, Task>? prepareConnection = null, Func<int, CancellationToken, Task>? retryDelay = null)
    {
        this.codec = codec; this.afterFirstRender = afterFirstRender;
        this.apiFactory = apiFactory ?? (origin => new BellApi(origin)); this.prepareConnection = prepareConnection;
        this.retryDelay = retryDelay ?? ((attempt, token) => Task.Delay(ReconnectBackoff.Ms(attempt), token));
    }
    public Task RetryDelayAsync(int attempt, CancellationToken token) => retryDelay(attempt, token);
    // login-billing 1.76: AI use needs this device's paid period; the first setup's guide Bot is free. Asked at every use, so an expiry applies at once. The Windows app sets it; Linux and Android keep their own gate.
    public Func<bool> Paid { get; set; } = () => true;
    public async Task EnsureAiAsync(string? botId)
    {
        if (Paid()) return;
        if (botId is not null && api is not null && connection is not null)
        {
            SetupState? setup = null;
            try { setup = await new SetupApi(api).StatusAsync(connection.Token); }
            catch (Exception) { }   // an unread setup names no guide: refused
            if (setup is { Complete: false } && setup.GuideBotId == botId) return;
        }
        throw new AiNotAllowedException();
    }
    private async Task<string?> AiRefusalAsync(ChatTarget target)
    {
        try { await EnsureAiAsync(target.IsRoom ? null : target.Id); return null; }
        catch (AiNotAllowedException refusal) { return refusal.Message; }
    }
    public async Task RestartBotAsync(string id, CancellationToken token) { await EnsureAiAsync(id); await Management.RestartBotAsync(id, token); }
    public async Task RunScheduleAsync(ScheduledEntry entry, CancellationToken token) { await EnsureAiAsync(null); await Planning.RunScheduleAsync(entry, token); }
    public async Task SaveScheduleAsync(ChatTarget target, string? id, Dictionary<string, object?> body, CancellationToken token) { await EnsureAiAsync(null); await Planning.SaveScheduleAsync(target, id, body, token); }
    // False when the last failed connection was a refused login: retrying cannot fix it, the login page or the message stays.
    public bool ConnectionRetryable { get; private set; } = true;
    private BellApi? api;
    private CancellationTokenSource? connection;
    private CancellationTokenSource? selection;
    private readonly Dictionary<(string, ChatTarget), ConversationDraft> drafts = [];
    // Mac ConversationTimelineState.pendingSends: the owner's own messages shown before the server history has them.
    private readonly Dictionary<(string, ChatTarget), List<PendingSend>> pendingSends = [];
    private readonly SemaphoreSlim refreshLock = new(1);
    private List<ConversationEntry> all = [];
    private SeatApproval[] seatApprovals = [];
    private QueueItem[] queue = [];
    private string search = "";
    private string? connectionError;
    private bool needsLogin;
    private string connectionStatus = CoreStrings.Workspace_connectionStatus_1;
    public string OwnerName { get; private set; } = CoreStrings.Approvals_HistoryRows_1;
    /// <summary>The Owner's open seat tool approvals, oldest first (seat-approvals.md); empty when the body has none or cannot say. Read again on every server event and after every answer.</summary>
    public IReadOnlyList<SeatApproval> SeatApprovals => seatApprovals;
    public event Action? SeatApprovalsChanged;
    /// <summary>Answers one entry (approve_once or deny), then reads the entries again whatever the outcome: a 409 means another front answered first.</summary>
    public async Task<SeatApprovalOutcome> AnswerSeatApprovalAsync(SeatApproval approval, string decision)
    {
        var current = api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1); var token = connection!.Token;
        var outcome = await current.AnswerSeatApprovalAsync(approval.Id, decision, token);
        try { await RefreshAsync(current, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch (Exception) { }   // the next event or refresh reads it again
        return outcome;
    }
    /// <summary>The Owner profile as last read (avatar body omitted), null until read on this connection.</summary>
    public OwnerProfile? Owner { get; private set; }
    // Above the member list only while both Claude slots are limited (Kiro, same as Web loadAccountsBanner).
    public string AccountsBanner { get; private set; } = "";
    public string AuthMode { get; private set; } = "local";
    private ConversationEntry? selected;
    private bool hasMore;
    // history.machine.json: the first page of the open conversation or seat.
    private readonly StateMachineRunner history = new(StateMachines.Load("history"));
    private string History => history.Value.GetValue<string>();
    private bool preview;
    private bool ready;
    private readonly Dictionary<ImageAttachment, TImage> attachmentPreviews = [];
    private CancellationTokenSource? screenCancellation;
    private bool screenVisible;
    private string screenText = "", screenRaw = "";
    private bool screenOnline, screenMachine;
    private string? screenError;
    private ScreenInputModel? screenInput;
    private string? actionError;
    // stop.machine.json: one stop request at a time. The member it names is only known while one runs.
    private readonly StateMachineRunner stop = new(StateMachines.Load("stop"));
    private string? stopTarget;
    private string? stoppingBotId => stop.Value.GetValue<string>() == "stopping" ? stopTarget : null;
    private StopNotice? stopResult;
    private readonly Dictionary<string, Task<TImage>> avatars = [];
    // F14: decoded message images, shared between cards and re-opened conversations; the oldest go first. Cleared with the avatars on sign-out and on a new connection, so a key never outlives its server.
    private readonly Dictionary<string, Task<TImage>> thumbnails = []; private readonly Queue<string> thumbnailOrder = [];
    private const int ThumbnailLimit = 64;
    public Task<TImage> ThumbnailAsync(string path, int limit, Func<byte[], Task<TImage>> decode, CancellationToken token)
    {
        var key = limit + ":" + path;
        if (!(thumbnails.TryGetValue(key, out var shared) && !shared.IsFaulted && !shared.IsCanceled))
        {
            shared = LoadAsync(); thumbnails[key] = shared; thumbnailOrder.Enqueue(key);
            while (thumbnailOrder.Count > ThumbnailLimit) thumbnails.Remove(thumbnailOrder.Dequeue());
        }
        return shared.WaitAsync(token);
        async Task<TImage> LoadAsync() => await decode(await ImageAsync(path, ViewToken));
    }

    public ObservableCollection<ConversationEntry> Entries { get; } = [];
    public ObservableCollection<MessageItem> Messages { get; } = [];
    public CancellationToken ViewToken => selection?.Token ?? connection?.Token ?? CancellationToken.None;
    public CancellationToken ConnectionToken => connection?.Token ?? CancellationToken.None;
    public BellApi? Api => api;
    public Task RefreshAsync() => api is null || connection is null ? Task.CompletedTask : RefreshAsync(api, connection.Token);
    public ManagementApi Management => new(api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1));
    public PlanningApi Planning => new(api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1));
    public GoalsApi Goals => new(api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1));
    // 端末 (16a): the registry as last read and the check results live for one connection, as on the Mac (empty after a reconnect and a sign-out).
    private TerminalsModel? terminals;
    // 16c: this PC's facts; a render or a test sets another before Terminals is first used.
    public IThisPc ThisPc { get; set; } = new ThisPcSystem();
    public TerminalsModel Terminals => terminals ??= new(new TerminalsApi(api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1)), ThisPc);
    public event Action? ServerChanged;
    // The member and room lists were just read again (an open editor checks whether its member is gone).
    public event Action? RosterChanged;
    // Mac eventRevision: the server events that make an open goal view read its goals again (see GoalEvents).
    public event Action? GoalEvent;
    public event Action? UpdatesChanged;
    public event Action<string?>? SettingsChanged;
    // The members "job-titles" change notice (job-titles.md): the master or a request changed.
    public event Action? JobTitlesChanged;
    public event Action<BrowserSessionOpened>? BrowserSessionOpened;
    // a485 7c: login.requested / login.* / session.* on the stream; an app with a session reads its requests and session list again.
    public event Action? LoginEvent;
    public event Action<MessageNotification>? MessageArrived;
    public ConversationEntry[] Conversations => all.ToArray();
    public Bot[] Bots => all.Where(entry => entry.Bot is not null).Select(entry => entry.Bot!).ToArray();
    public string? ActionError { get => actionError; private set { actionError = value; Changed(); } }
    public bool ScreenVisible { get => screenVisible; private set { screenVisible = value; Changed(); Changed(nameof(ProfileVisible)); } }
    public bool ProfileVisible => !ScreenVisible;
    // What the terminal shows: the screen, or the empty-state line (Mac BotTerminalView value).
    public string Screen => screenText;
    public bool ScreenOnline => screenOnline;
    // A machine seat has no terminal: the app shows the screen text without the key bar.
    public bool ScreenMachine => screenMachine;
    public string? ScreenError => screenError;
    // Mac status line: a failed read shows its error instead (in red), otherwise "1秒ごとに更新" while the seat is online.
    public string ScreenStatus => screenError ?? (screenOnline ? CoreStrings.Workspace_ScreenStatus_1 : CoreStrings.SettingsModels_RowText_1);
    public ScreenInputModel? ScreenInput => screenInput;
    private TaskCompletionSource screenFirstRead = new(TaskCreationOptions.RunContinuationsAsynchronously);
    // Completes when the first read of the open screen (and its approval check) has finished or failed; the renders and tests wait on it.
    public Task ScreenFirstRead => screenFirstRead.Task;
    // Where the screen key bar sends a failure the Mac would report to diagnostics; tests replace it.
    public Action<Exception, string, string>? ScreenFailureReport { get; set; }
    private void SetScreen(string raw, bool online, string? error, bool machine)
    {
        var text = raw.Length != 0 ? raw : online ? CoreStrings.Workspace_SetScreen_1 : CoreStrings.Workspace_SetScreen_2;
        // Only a real change is published, so the terminal's selection and scroll position survive an unchanged second.
        var changed = text != screenText || online != screenOnline || error != screenError || machine != screenMachine;
        screenRaw = raw; screenText = text; screenOnline = online; screenError = error; screenMachine = machine;
        if (changed) { Changed(nameof(Screen)); Changed(nameof(ScreenOnline)); Changed(nameof(ScreenMachine)); Changed(nameof(ScreenError)); Changed(nameof(ScreenStatus)); }
    }
    public bool CanShowScreen => selected is { Target.IsRoom: false };
    public AttachmentPreview<TImage>[] Attachments => Draft?.Attachments.Select((image, index) => new AttachmentPreview<TImage>(image, attachmentPreviews[image], index + 1)).ToArray() ?? [];
    public string Search { get => search; set { search = value; Changed(); if (Filter()) Changed(nameof(Selected)); } }
    public string? ConnectionError { get => connectionError; private set { connectionError = value; Changed(); } }
    // a485: what the server said about app sessions on the last read (null = a server without them: today's login path). When it enforces them, a missing or refused session is answered by the server's own login (LoginFlow), not by Access.
    public LoginInfo? Login { get; private set; }
    public bool SessionLoginRequired => Login is { Capability: true };
    public bool NeedsLogin { get => needsLogin; private set { needsLogin = value; Changed(); } }
    public string ConnectionStatus { get => connectionStatus; private set { connectionStatus = value; Changed(); } }
    public ConversationEntry? Selected => selected;
    public bool SelectedFastMode => selected?.FastMode == true;
    public bool HasSelection => selected is not null;
    public bool Connected => ready;
    public bool Opening { get; private set; }
    public string EditLabel => IsRoom ? CoreStrings.Workspace_EditLabel_1 : CoreStrings.Workspace_EditLabel_2;
    public bool CanAttach => HasSelection && Draft is { Attaching: false };
    public bool IsRoom => selected?.Target.IsRoom == true;
    public string? SelectedBotName => selected?.Bot?.Name;
    public string Title => selected?.Name ?? CoreStrings.Workspace_Title_1;
    public string OnlineSummary => CoreStrings.Workspace_OnlineSummary_1(all.Count(entry => entry.Bot?.Online == true));
    public string ConversationSubtitle => selected?.Bot is { } bot ? bot.Online ? CoreStrings.Workspace_ConversationSubtitle_1 : CoreStrings.Workspace_PresenceLabel_3 : selected?.Room is { } room ? CoreStrings.Workspace_ConversationSubtitle_3(room.MemberIds.Length) : "";
    private QueueItem[] SelectedQueue => selected is { } entry ? QueueItem.DisplayItems(queue.Where(item => entry.Target.IsRoom ? item.Context == "room" && item.ContextId == entry.Target.Id : item.BotId == entry.Target.Id)) : [];
    public string ActivityText => selected is { } entry ? string.Join('\n', SelectedQueue.Select(item => item.Line(entry.Name))) : "";
    public bool HasActivity => SelectedQueue.Length != 0;
    // The active tool run (machine-stream.md "Live tool input preview"): the seat is working and nothing after the run is shown, a result, or another tool call.
    // In a room the run belongs to one member: that member's own running delivery and that member's own later rows decide, as the member's direct chat does (Owner 2026-12-04).
    public bool IsLiveToolRun(TimelineMessage head)
    {
        // A room run joins any member's rows: it is live when its newest row's member is working.
        var owner = selected?.Target.IsRoom == true ? (head.MachineEvent?.Folded.LastOrDefault() ?? head).RoomMember?.Id : null;
        if (!SelectedQueue.Any(item => item.Status == "running" && (owner is null || item.BotId == owner))) return false;
        var at = Messages.ToList().FindIndex(item => item.Message.Id == head.Id);
        return at >= 0 && Messages.Skip(at + 1).Where(item => owner is null || item.Message.RoomMember?.Id == owner).All(item => item.Message.MachineEvent is { IsFolded: true, View: not ("result" or "tool_use") });
    }
    // A direct chat's running line: the server's workingWord (or the plain queued/running word); null when idle or in a room. The view adds the moving dots.
    public string? DirectWorkingWord => selected is { Target.IsRoom: false } && SelectedQueue.FirstOrDefault(item => item.IsActive) is { } item
        ? item.Status == "queued" ? CoreStrings.QueueState_Line_1 : item.WorkingWord is { Length: > 0 } word ? word : CoreStrings.QueueState_Line_2 : null;
    // One line per running/queued delivery; a room line carries the member's stop button (Mac queueStrip).
    public ActivityRow[] ActivityRows
    {
        get
        {
            if (selected is not { } entry) return [];
            var display = SelectedQueue;
            return display.Select(item => new ActivityRow(entry.Target.IsRoom ? item.Line(entry.Name) : item.StatusText, QueueItem.IsStopRow(item, display, entry.Target.IsRoom, entry.Room?.MemberIds ?? []) ? item.BotId : null, item.BotName ?? entry.Name, item.BotId is { } id && id == stoppingBotId)).ToArray();
        }
    }
    public bool StopEnabled => stoppingBotId is null;
    public StopNotice? StopResult { get => stopResult; internal set { stopResult = value; Changed(); } }
    public bool CurrentBotCanStop => selected is { Target: { IsRoom: false, Id: var id } } && queue.Any(item => item.BotId == id && item.IsActive);
    public bool LoadFailed { get => History == "failed"; private set { history.Send(value ? "FAILED" : "CLEAR"); Changed(); } }
    // room-v2: choosing members is "member"; otherwise the draft's default / auto / all.
    public string SendMode => ReplyMembers.Any(item => item.Selected) ? RoomSendMode.Member : Draft?.Mode ?? RoomSendMode.Default;
    public string? DefaultRecipientName => selected?.Room is { } room && (room.DefaultBotId is { Length: > 0 } id && room.MemberIds.Contains(id) ? id : room.MemberIds.FirstOrDefault()) is { } botId ? MemberName(botId) ?? botId : null;
    public string ReplyTargetLabel => ReplyTarget.Label(SendMode, ReplyMembers.Where(item => item.Selected).Select(item => item.Name).ToArray(), DefaultRecipientName);
    public string ModeLabel(string mode) => ReplyTarget.Label(mode, [], DefaultRecipientName);
    public string? MemberName(string id) => all.FirstOrDefault(entry => entry.Target == new ChatTarget(id, false))?.Bot?.DisplayName;
    public ConversationEntry? MemberEntry(string id) => all.FirstOrDefault(entry => entry.Target == new ChatTarget(id, false));
    private string? PlainName(string id) => MemberEntry(id)?.Bot?.Name; // without the 担当 that MemberName joins on
    // The names of rows, quotes and forwards in this app's language (clone-chat.md "Speaker name").
    public string? CloneSender(TimelineMessage message) => CloneChat.Sender(message, PlainName);
    public string? PeerName(TimelineMessage message) => CloneSender(message) ?? SystemSender(message.Peer) ?? message.PeerName;
    public string? QuoteSender(ReplyReference quote) => CloneChat.Marked(quote.SenderClone, PlainName) ?? SystemSender(quote.SenderId) ?? quote.SenderName;
    public string? ForwardedFrom(MessageOrigin origin) => CloneChat.Marked(origin.FromClone, PlainName) ?? SystemSender(origin.FromId) ?? origin.FromName;
    // The server's two fixed senders (member-identity.mjs) carry Japanese names, so the id names them here.
    public string? SystemSender(string? id) => id switch { "scheduler" => CoreStrings.Member_Scheduler, "user" => OwnerName, _ => null };
    public string Server => api?.Origin.AbsoluteUri ?? "";
    public bool HasMore { get => hasMore; private set { hasMore = value; Changed(); } }
    public bool Loading { get => History == "loading"; private set { history.Send(value ? "READ" : "DONE"); Changed(); Changed(nameof(CanSend)); } }
    private ConversationDraft? Draft => selected is null ? null : drafts.GetValueOrDefault((Server, selected.Target));
    public string DraftText { get => Draft?.Text ?? ""; set { if (Draft is { } draft) draft.Text = value; Changed(); Changed(nameof(CanSend)); } }
    public string? SendError => Draft?.Error;
    // 決裁箱 チャットを開く: ordinary editable text in that member's draft, never sent.
    public void QuoteDecision(ChatTarget target, string title, string? context)
    {
        var key = (Server, target);
        if (!drafts.TryGetValue(key, out var draft)) drafts[key] = draft = new ConversationDraft();
        draft.Text = Approvals.QuoteIntoDraft(draft.Text, CoreStrings.Approvals_QuoteHeader, title, context);
        if (selected?.Target == target) { Changed(nameof(DraftText)); Changed(nameof(CanSend)); }
    }
    public string SendLabel => Draft?.Attaching == true ? CoreStrings.Workspace_SendLabel_1 : Draft?.Sending == true ? CoreStrings.Workspace_SendLabel_2 : CoreStrings.Workspace_SendLabel_3;
    public bool CanSend => api is not null && selected is not null && !Loading && Draft is { Sending: false, Attaching: false, HasContent: true };
    public ObservableCollection<MemberChoice> ReplyMembers { get; } = [];
    // Reply to a chosen message (conversation reply.md). Not the room's 返信者 (ReplyMembers): that picks who answers, this picks what is answered.
    public ReplyReference? Quote => Draft?.Quote;
    // selection: the part of the text the Owner selected (引用して返信); null replies to the whole message.
    public void StartQuote(TimelineMessage message, QuoteSelection? selection = null)
    {
        if (Draft is not { } draft || !Timeline.IsQuotable(message) || selection is { Text: var text } && string.IsNullOrWhiteSpace(text)) return;
        draft.Quote = ReplyReference.Local(message, message.IsOutgoing ? OwnerName : CloneSender(message) ?? SystemSender(message.Kind == "peer" ? message.Peer : message.Sender?.Id) ?? message.Sender?.Title ?? selected?.Name ?? "", selection);
        draft.Selection = selection;
        Changed(nameof(Quote));
    }
    public void CancelQuote() { if (Draft is { } draft) { draft.Quote = null; draft.Selection = null; Changed(nameof(Quote)); } }
    // Raised with the id of a loaded row the view should scroll to; the quote tells the view which part to highlight.
    public event Action<string, ReplyReference?>? ScrollToMessage;
    // Tap on a quote: scroll to the original when it is loaded, else load older pages until it appears or there are no more (reply.md "Jump").
    public async Task JumpToAsync(ReplyReference quote)
    {
        if (selection?.Token is not { } token) return;
        ActionError = null; var id = quote.Id;
        while (!Messages.Any(item => item.Message.Id == id) && HasMore && !Loading && !token.IsCancellationRequested && ConnectionError is null)
        {
            var before = Messages.Count;
            await LoadOlderAsync();
            if (Messages.Count == before) break;
        }
        if (token.IsCancellationRequested) return;
        if (Messages.Any(item => item.Message.Id == id)) ScrollToMessage?.Invoke(id, quote);
        else if (!HasMore && ConnectionError is null) ActionError = Timeline.QuoteNotFound;
    }
    public string Profile => selected?.Bot is { } bot
        ? CoreStrings.Workspace_Profile_4(bot.DisplayName, (bot.Online ? CoreStrings.Workspace_ConversationSubtitle_1 : CoreStrings.Workspace_PresenceLabel_3), Empty(bot.Position), Empty(bot.ProfileText), Empty(bot.Personality), Empty(bot.SpeechStyle), Empty(bot.Role), bot.Harness, Empty(bot.Model, CoreStrings.UserRules_Label_9))
        : selected?.Room is { } room ? CoreStrings.Workspace_Profile_5(room.Name, Empty(room.Purpose), string.Join('\n', room.MemberIds.Select(id => all.FirstOrDefault(item => item.Target == new ChatTarget(id, false))?.Name ?? id))) : CoreStrings.Workspace_Profile_6;
    private static string Empty(string value, string? replacement = null) => string.IsNullOrWhiteSpace(value) ? replacement ?? CoreStrings.PlanningModels_StatusText_4 : value;
    public event PropertyChangedEventHandler? PropertyChanged;
    public event Action<bool>? ScrollToBottom;
    // Raised once the server has accepted a send; the window uses it to close the touch keyboard.
    public event Action? SendAccepted;
    private void Changed([CallerMemberName] string? name = null)
    {
        PropertyChanged?.Invoke(this, new(name));
        if (name == nameof(Selected)) PropertyChanged?.Invoke(this, new(nameof(SelectedFastMode)));
    }
    private void ActivityChanged() { Changed(nameof(ActivityText)); Changed(nameof(HasActivity)); Changed(nameof(ActivityRows)); Changed(nameof(StopEnabled)); Changed(nameof(CurrentBotCanStop)); }
    private void DraftChanged() { Changed(nameof(Quote)); Changed(nameof(DraftText)); Changed(nameof(SendError)); Changed(nameof(SendLabel)); Changed(nameof(CanSend)); Changed(nameof(CanAttach)); Changed(nameof(Attachments)); }

    // The AI list of this connection (app-harness-list.md rule 1): memory only, Unanswered until the read comes back.
    public HarnessList Harnesses { get; private set; } = HarnessList.Unanswered;
    private async Task ReadHarnessesAsync(BellApi current, CancellationToken token)
    {
        try
        {
            var list = await HarnessList.ReadAsync(current, token);
            if (api != current || token.IsCancellationRequested) return;
            Harnesses = list; Changed(nameof(Harnesses));
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    public async Task ConnectAsync(string address, bool listen = true)
    {
        var origin = ServerOrigin.Parse(address);
        ready = false;
        SaveReplyMembers();
        ReturnToProfile();
        // a471-scroll-jump: a reconnect to the same server keeps the open conversation, its rows, the echoes and the list; the roster read at the end merges the fresh rows in like any refresh, so what the
        // Owner is reading stays where it is. Another server, or no open conversation, starts clean.
        var keep = selected is not null && api is not null && api.Origin == origin;
        connection?.Cancel();
        selection?.Cancel();
        api?.Dispose();
        connection?.Dispose();
        api = apiFactory(origin);
        terminals = null;
        Harnesses = HarnessList.Unanswered;
        avatars.Clear(); thumbnails.Clear(); thumbnailOrder.Clear();
        connection = new CancellationTokenSource();
        if (keep) { selection?.Dispose(); selection = CancellationTokenSource.CreateLinkedTokenSource(connection.Token); }
        if (!keep) selected = null;
        stop.Send("RESET"); stopResult = null; history.Send("CLEAR");
        pendingBotDeletions.Clear(); queue = []; Owner = null; OwnerName = CoreStrings.Approvals_HistoryRows_1; AuthMode = "local";
        if (!keep) { all.Clear(); profiles.Clear(); pendingSends.Clear(); Entries.Clear(); Messages.Clear(); ReplyMembers.Clear(); }
        Changed(nameof(OwnerName)); Changed(nameof(AuthMode)); Changed(nameof(OnlineSummary));
        if (!keep) HasMore = false;
        Loading = false;
        Changed(nameof(Selected)); Changed(nameof(HasSelection)); Changed(nameof(Connected)); Changed(nameof(EditLabel)); Changed(nameof(CanShowScreen)); Changed(nameof(IsRoom)); Changed(nameof(Title)); Changed(nameof(Profile)); Changed(nameof(Server)); DraftChanged();
        ConnectionError = null;
        ConnectionRetryable = true;
        NeedsLogin = false;
        ActionError = null;
        ConnectionStatus = CoreStrings.Workspace_ConnectAsync_2;
        var current = api;
        var probing = false; // the home probe is optional: Access refusing it is "not a home server", not a lost sign-in
        current.AuthenticationRequired += () => { if (api == current && !probing) NeedsLogin = true; };
        var token = connection.Token;
        try
        {
            if (prepareConnection is not null) await prepareConnection(origin);
            token.ThrowIfCancellationRequested();
            // GET /api/session carries no login block any more: the home part's own probe says whether this server takes a console-code login (app-sessions.md section 4).
            probing = true;
            HomeProbe? home;
            try { home = await HomeLoginApi.ProbeAsync(current, token); } finally { probing = false; }
            var session = await current.GetAsync<SessionInfo>("/api/session", token);
            AuthMode = session.AuthMode; Login = home is null ? null : new LoginInfo { Capability = true, Bound = home.Bound, Enforced = home.Enforced }; Changed(nameof(AuthMode)); Changed(nameof(Login));
            if (!session.Authenticated) { ConnectionRetryable = false; NeedsLogin = session.AuthMode == "cloudflare" || SessionLoginRequired; throw new BellApiException(SessionLoginRequired ? CoreStrings.Workspace_ConnectAsync_3 : NeedsLogin ? CoreStrings.BellApi_RawAsync_1 : CoreStrings.Workspace_ConnectAsync_5); }
            // A home server that has no owner yet is bound by the first console code: with no token held, the app asks for the code first.
            if (Login is { Bound: false } && current.SessionToken is null) { ConnectionRetryable = false; NeedsLogin = true; throw new BellApiException(CoreStrings.Workspace_ConnectAsync_3); }
            _ = ReadHarnessesAsync(current, token);
            await RefreshAsync(current, token);
            ready = true; Changed(nameof(Connected));
            ConnectionStatus = CoreStrings.Workspace_ConnectAsync_6;
            if (listen) StartListening(current, token);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        // a485 (app-sessions.md 7a): the server cannot judge a session right now (restart, rollback). The stored token stays; the page retries on the backoff.
        catch (BellApiException unavailable) when (unavailable.Code == "SESSION_STORE_UNAVAILABLE") { if (api == current) { ConnectionError = CoreStrings.SignIn_ServerNotReady_1; ConnectionStatus = CoreStrings.Workspace_ConnectAsync_8; } }
        catch (Exception error) { if (api == current) { if (error is BellApiException { RequiresLogin: true }) ConnectionRetryable = false; ConnectionError = error.Message; ConnectionStatus = CoreStrings.Workspace_ConnectAsync_8; } }
    }

    // Trony 11-08: only cancel, sign-out and a refused login stop; every other failure is shown and reconnects on the backoff (the Mac stops on a malformed stream).
    private static string? ReconnectText(Exception error) => error switch
    {
        BellApiException { RequiresLogin: true } => null,
        BellApiException { Code: BellApiException.StreamEndedCode } => BellApiException.StreamEndedMessage,
        BellApiException { Status: { } status } when (int)status == 429 || (int)status >= 500 => BellApiException.ConnectFailedMessage,
        // The 30 s handshake limit cancels without our token being cancelled: that is a connection failure too.
        System.Net.Http.HttpRequestException or IOException or OperationCanceledException => BellApiException.ConnectFailedMessage,
        _ => CoreStrings.Workspace_ReconnectText_1(BellApiException.ConnectFailedMessage, error.Message)
    };

    private CancellationTokenSource? listening;
    private void StartListening(BellApi current, CancellationToken token) { listening?.Cancel(); listening = CancellationTokenSource.CreateLinkedTokenSource(token); Listen(current, listening.Token); }
    // F16: a backgrounded phone drops the event stream (push covers messages); the connection, the open conversation and the list stay.
    public void PauseListening() { listening?.Cancel(); listening = null; }
    // Foreground again: read the list once (events were missed), then reopen the stream. A no-op while the stream runs or the connection is not ready.
    public async Task ResumeListeningAsync()
    {
        if (listening is not null || !ready || api is not { } current || connection is not { IsCancellationRequested: false } source) return;
        StartListening(current, source.Token);
        _ = ReadHarnessesAsync(current, source.Token);
        try { await RefreshAsync(current, source.Token); ServerChanged?.Invoke(); } catch (Exception) when (!source.IsCancellationRequested) { }
    }
    // One stream at a time: after it ends or fails to open, wait the backoff (0/1/2/4/8/15 s) and open the next. Only cancel, sign-out, a new connection or a non-retryable error leaves the loop.
    // stream.machine.json, one machine per listening: a new one replaces it after a pause or a new connection.
    private void Listen(BellApi current, CancellationToken token)
    {
        var attempt = 0; string? reconnecting = null; long started = 0;
        StateMachineRunner stream = null!;
        stream = new(StateMachines.Load("stream"), new()
        {
            Actions = new Dictionary<string, Action<JsonObject, JsonElement?>>
            {
                ["open"] = (_, _) => _ = OpenAsync(),
                ["wait"] = (_, _) => _ = WaitAsync(),
            },
        });
        stream.Send("LISTEN");

        async Task OpenAsync()
        {
            started = System.Diagnostics.Stopwatch.GetTimestamp();
            try
            {
                using var streamCts = CancellationTokenSource.CreateLinkedTokenSource(token); refreshFault = null;
                var connected = false;
                await foreach (var (eventName, item) in current.NamedEventsAsync(streamCts.Token))
                {
                    var hadError = ConnectionError is not null; var recovered = reconnecting is not null;
                    if (recovered && ConnectionError == reconnecting) ConnectionError = null;
                    reconnecting = null;
                    ConnectionStatus = CoreStrings.Workspace_ListenAsync_1;
                    stream.Send("RECEIVED");
                    if (!connected) { connected = true; readsById = true; } // a swapped server is met here
                    if (recovered) _ = ReadHarnessesAsync(current, token); // an updated server offers a new list
                    var typeName = item.TryGetProperty("type", out var type) && type.ValueKind == System.Text.Json.JsonValueKind.String ? type.GetString() : null;
                    if (JobTitles.IsNotice(item)) JobTitlesChanged?.Invoke();
                    if (typeName == "updates") UpdatesChanged?.Invoke();
                    else if (typeName == "settings") SettingsChanged?.Invoke(item.TryGetProperty("featureId", out var fid) && fid.ValueKind == System.Text.Json.JsonValueKind.String ? fid.GetString() : null);
                    else if (typeName == "browser_session_opened") { if (Core.BrowserSessionOpened.From(item) is { } opened) BrowserSessionOpened?.Invoke(opened); }
                    else if (typeName is not null && (typeName.StartsWith("login.") || typeName.StartsWith("session."))) LoginEvent?.Invoke();
                    // Events may have been missed while the stream was down, so the first event after a reconnect reads everything again.
                    if (recovered || item.EnumerateObject().Any()) { if (GoalEvents.ShouldReload(item, hadError, eventName)) GoalEvent?.Invoke(); RequestRefresh(current, token, streamCts, recovered ? EventLists.All : EventListRule.For(item), recovered ? null : EventListRule.ChatsFor(item)); }
                }
                stream.Send("ENDED");
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { stream.Send("CANCELLED"); }
            catch (Exception streamError)
            {
                var error = refreshFault ?? streamError;
                if (api != current || token.IsCancellationRequested) { stream.Send("CANCELLED"); return; }
                reconnecting = ReconnectText(error);
                ConnectionError = reconnecting ?? error.Message;
                ConnectionStatus = reconnecting is null ? CoreStrings.Workspace_ListenAsync_2 : CoreStrings.Workspace_ListenAsync_3;
                stream.Send(reconnecting is null ? "REFUSED" : "FAILED");
            }
        }

        async Task WaitAsync()
        {
            // Mac: a stream that stayed up over 30 s starts the schedule again; a connection that drops at once keeps backing off.
            if (System.Diagnostics.Stopwatch.GetElapsedTime(started) > ReconnectBackoff.StableConnection) attempt = 0;
            try { await RetryDelayAsync(attempt++, token); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { stream.Send("CANCELLED"); return; }
            stream.Send("DUE");
        }
    }

    // F4: events that arrive while a refresh runs share the next one (single flight) instead of queueing one full reload each. A failed refresh ends the stream so the reconnect path handles it as before.
    /// <summary>False while the window is minimized: the one-second screen read waits (F15).</summary>
    public bool ScreenReading { get; set; } = true;
    private Exception? refreshFault;
    // refresh.machine.json: one read of the list at a time. The flight is the request that started it; later ones only ask for one more read.
    private StateMachineRunner? refresh;
    private (BellApi Api, CancellationToken Token, CancellationTokenSource Stream) refreshFlight, refreshLatest;
    private CancellationTokenRegistration spacingCancel;
    // The lists the events since the last read asked for. A read takes them; events during it add theirs to the next read.
    private EventLists refreshLists;
    // The conversations they named, kept the same way; owedAll: the open one whatever it is.
    private bool owedAll; private readonly HashSet<ChatTarget> owedChats = [];
    private void Owe(ChatTarget[]? chats) { if (chats is null) owedAll = true; else owedChats.UnionWith(chats); }
    private void RequestRefresh(BellApi current, CancellationToken token, CancellationTokenSource stream, EventLists lists, ChatTarget[]? chats)
    {
        refreshLists |= lists; Owe(chats);
        refresh ??= new(StateMachines.Load("refresh"), new()
        {
            Clock = new ContextClock(),
            Actions = new Dictionary<string, Action<JsonObject, JsonElement?>>
            {
                ["read"] = (_, _) => _ = ReadListAsync(),
                ["watchCancel"] = (_, _) => spacingCancel = refreshFlight.Token.Register(() => refresh!.Send("SPACING_CANCELLED")),
                ["unwatchCancel"] = (_, _) => spacingCancel.Unregister(),
            },
        });
        refreshLatest = (current, token, stream);
        if (refresh.Value.GetValue<string>() == "idle") refreshFlight = refreshLatest;
        refresh.Send("REQUEST");
    }

    private async Task ReadListAsync()
    {
        var (current, token, stream) = refreshFlight;
        var lists = refreshLists; refreshLists = EventLists.None;
        ChatTarget[]? chats = owedAll ? null : [.. owedChats]; owedAll = false; owedChats.Clear();
        try { await RefreshAsync(current, token, notify: true, lists, chats); ServerChanged?.Invoke(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { refresh!.Send("CANCELLED"); return; }
        catch (Exception error)
        {
            refresh!.Send("FAILED");
            // A newer stream asked during this read: nothing else may follow, so what it is owed is read now.
            if (refreshLatest.Stream != stream) { refreshFlight = refreshLatest; refresh.Send("REQUEST"); return; }
            refreshFault = error;
            // The stream that asked for this read may already be disposed; the machine must leave "reading" either way.
            try { stream.Cancel(); } catch (ObjectDisposedException) { }
            return;
        }
        refresh!.Send("READ");
    }

    // An optional notice like Web: an older body (404) or a failed read only hides it; the next list refresh reads it again.
    private static async Task<string> AccountsBannerAsync(BellApi current, CancellationToken token)
    {
        try { return string.Join(" / ", AccountText.BannerTexts(await new HarnessAccountsApi(current).ReadAsync(token), DateTimeOffset.Now)); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch (Exception) { return ""; }
    }

    // The last answers of the two lists the rows are built from: a read that an event limited to other lists rebuilds the rows from these.
    private BotsResponse? heldBots; private RoomsResponse? heldRooms;
    private async Task RefreshAsync(BellApi current, CancellationToken token, bool notify = false, EventLists lists = EventLists.All, ChatTarget[]? chats = null)
    {
        await refreshLock.WaitAsync(token);
        try
        {
            if (heldBots is null || heldRooms is null) lists = EventLists.All;
            // F13: the reads are independent, so they run together (the first failure in this order is the one thrown, as before).
            // Only the lists asked for are read (EventListRule); the others keep their last values.
            var botsTask = lists.HasFlag(EventLists.Bots) ? current.GetAsync<BotsResponse>("/api/bots?avatar=omit&profile=omit", token) : null;
            var roomsTask = lists.HasFlag(EventLists.Rooms) ? current.GetAsync<RoomsResponse>("/api/rooms?avatar=omit", token) : null;
            var activityTask = lists.HasFlag(EventLists.Queue) ? current.GetAsync<QueueResponse>("/api/queue", token) : null;
            var ownerTask = lists.HasFlag(EventLists.Owner) ? current.GetAsync<OwnerResponse>("/api/owner?avatar=omit", token) : null;
            var bannerTask = lists.HasFlag(EventLists.Banner) ? AccountsBannerAsync(current, token) : null;
            var seatTask = lists.HasFlag(EventLists.SeatApprovals) ? current.SeatApprovalsAsync(token) : null;
            await Task.WhenAll(new Task?[] { botsTask, roomsTask, activityTask, ownerTask, bannerTask, seatTask }.OfType<Task>()).ConfigureAwait(true);
            var bots = heldBots = botsTask?.Result ?? heldBots!; var rooms = heldRooms = roomsTask?.Result ?? heldRooms!; var seat = seatTask?.Result ?? seatApprovals;
            token.ThrowIfCancellationRequested();
            if (ownerTask?.Result is { } owner)
            {
                Owner = owner.Owner;
                var ownerName = string.IsNullOrWhiteSpace(owner.Owner.Name) ? CoreStrings.Approvals_HistoryRows_1 : owner.Owner.Name;
                if (OwnerName != ownerName) { OwnerName = ownerName; Changed(nameof(OwnerName)); }
            }
            if (bannerTask?.Result is { } accountsBanner && AccountsBanner != accountsBanner) { AccountsBanner = accountsBanner; Changed(nameof(AccountsBanner)); }
            if (activityTask?.Result is { } activity) queue = activity.Items;
            var previous = all.ToDictionary(entry => entry.Target);
            // Working is currentWork.state only, the same source as the work graph: turns started by a schedule or the member's own continuation have no running delivery.
            all = bots.Bots.Select(bot => new ConversationEntry(new(bot.Id, false), bot.DisplayName, CurrentWork.Label(bot.CurrentWork), bot.Recent?.At ?? DateTimeOffset.MinValue, bot, null, Server, bot.CurrentWork?.State == "working", seat.FirstOrDefault(item => item.BotId == bot.Id)))
                .Concat(rooms.Rooms.Select(room => new ConversationEntry(new(room.Id, true), room.Name, room.Summary is { Text.Length: > 0 } summary ? summary.Text : room.Recent is { Kind: not "machine_event" } recent ? recent.Preview : room.Purpose, room.Recent?.At ?? DateTimeOffset.MinValue, null, room, Server, FallbackBot: room.AvatarVersion.Length == 0 && room.DefaultBotId is { } defaultId ? bots.Bots.FirstOrDefault(bot => bot.Id == defaultId) : null).With(room.Presence(bots.Bots))))
                .Select(entry => entry.Bot is { ProfileLoaded: false } bare && profiles.TryGetValue(bare.Id, out var texts) ? WithProfile(entry, texts) : entry)
                .Select(entry => previous.TryGetValue(entry.Target, out var held) && SidebarRows.Same(held, entry) ? held : entry).ToList();
            if (notify)
                foreach (var entry in all)
                    if (previous.TryGetValue(entry.Target, out var before) && MessageNotification.FromRecent(Server, entry.Target, entry.Bot?.Name ?? entry.Name, before.Bot?.Recent ?? before.Room?.Recent, entry.Bot?.Recent ?? entry.Room?.Recent, PlainName) is { } notification) MessageArrived?.Invoke(notification);
            var usedAvatars = all.SelectMany(entry => new[] { entry.AvatarUrl, entry.LargeAvatarUrl }).ToHashSet(); foreach (var key in avatars.Keys.Where(key => !usedAvatars.Contains(key)).ToArray()) avatars.Remove(key);
            var known = all.Select(entry => entry.Target).ToHashSet();
            foreach (var key in drafts.Keys.Where(key => key.Item1 == Server && !known.Contains(key.Item2)).ToArray())
            {
                foreach (var image in drafts[key].Attachments) attachmentPreviews.Remove(image);
                drafts.Remove(key); pendingSends.Remove(key);
            }
            foreach (var id in profiles.Keys.Where(id => !known.Contains(new ChatTarget(id, false))).ToArray()) profiles.Remove(id);
            pendingBotDeletions.IntersectWith(all.Where(entry => entry.Bot is not null).Select(entry => entry.Target.Id));
            if (seatTask is not null) { seatApprovals = seat; SeatApprovalsChanged?.Invoke(); }
            // Before Filter: a replaced selected row must be the selection the list restores.
            var active = selected;
            if (active is not null) selected = all.FirstOrDefault(item => item.Target == active.Target);
            Filter();
            RosterChanged?.Invoke();
            Changed(nameof(OnlineSummary)); Changed(nameof(ConversationSubtitle));
            ActivityChanged();
            if (active is not null)
            {
                Changed(nameof(Selected)); Changed(nameof(HasSelection)); Changed(nameof(EditLabel)); Changed(nameof(CanShowScreen)); Changed(nameof(IsRoom)); Changed(nameof(Title)); Changed(nameof(Profile)); Changed(nameof(ReplyTargetLabel));
                if (selected is not null) { if (!await ReconcileSeatsAsync() && (chats?.Contains(selected.Target) ?? true)) await RefreshMessagesAsync(current, selected.Target, token); }
                else { ReturnToProfile(); selection?.Cancel(); Messages.Clear(); ReplyMembers.Clear(); HasMore = false; DraftChanged(); }
            }
        }
        // The lists of a failed read are still owed, and several callers do not show or retry it (resume, a seat answer): the next event reads them too.
        catch (Exception) when (!token.IsCancellationRequested) { refreshLists |= lists; Owe(chats); throw; }
        finally { refreshLock.Release(); }
    }

    // True when the selected row was inserted or replaced: the list lost its selection, so Selected is to be read again (a refresh raises it anyway).
    private bool Filter()
    {
        var want = all.Where(item => item.Name.Contains(search, StringComparison.CurrentCultureIgnoreCase))
            .OrderByDescending(item => item.Target.IsRoom).ThenByDescending(item => item.Pinned).ThenBy(item => item.PinnedTime ?? DateTimeOffset.MaxValue).ThenBy(item => item.Pinned ? item.Target.Id : "", StringComparer.Ordinal).ThenByDescending(item => item.RecentAt).ToArray();
        // Linux and Android read "nothing found" from the list's change event, so an empty result still raises one.
        if (want.Length == 0) { Entries.Clear(); return false; }
        // F49: only the rows that changed are touched, so the list keeps its other row views.
        var targets = want.Select(item => item.Target).ToHashSet();
        for (var at = Entries.Count - 1; at >= 0; at--) if (!targets.Contains(Entries[at].Target)) Entries.RemoveAt(at);
        var restore = false;
        for (var at = 0; at < want.Length; at++)
        {
            var row = want[at];
            if (at < Entries.Count && ReferenceEquals(Entries[at], row)) continue;
            var found = -1; for (var next = at; next < Entries.Count; next++) if (Entries[next].Target == row.Target) { found = next; break; }
            if (found < 0) Entries.Insert(at, row);
            else
            {
                if (found != at) Entries.Move(found, at);
                if (ReferenceEquals(Entries[at], row)) continue;
                Entries[at] = row;
            }
            restore |= row.Target == selected?.Target;
        }
        return restore;
    }

    public async Task SelectAsync(ConversationEntry entry)
    {
        SaveReplyMembers();
        ReturnToProfile();
        selection?.Cancel(); selection?.Dispose();
        selection = connection is null ? new CancellationTokenSource() : CancellationTokenSource.CreateLinkedTokenSource(connection.Token);
        var token = selection.Token;
        selected = entry; olderRead = null; seat = null; loadedClone = false;
        Changed(nameof(ConversationSubtitle));
        stopResult = null; history.Send("CLEAR"); Changed(nameof(StopResult)); Changed(nameof(LoadFailed));
        ActivityChanged();
        if (!drafts.ContainsKey((Server, entry.Target))) drafts[(Server, entry.Target)] = new ConversationDraft();
        Messages.Clear(); HasMore = false;
        ReplyMembers.Clear();
        foreach (var (id, name) in ReplyChoices(entry))
            ReplyMembers.Add(new MemberChoice(id, name, Draft!.Targets.Contains(id)));
        ActionError = null;
        SeatsChanged();
        Changed(nameof(Selected)); Changed(nameof(HasSelection)); Changed(nameof(EditLabel)); Changed(nameof(IsRoom)); Changed(nameof(Title)); Changed(nameof(Profile)); Changed(nameof(CanShowScreen)); Changed(nameof(ReplyTargetLabel)); DraftChanged();
        if (preview) { foreach (var item in PreviewMessages()) Messages.Add(new(item)); return; }
        if (api is null) return;
        // Beside the messages, never before them.
        _ = ReadProfileAsync();
        await ReadFirstPageAsync(entry, token);
    }

    private async Task ReadFirstPageAsync(ConversationEntry entry, CancellationToken token)
    {
        Loading = true;
        try
        {
            var page = await api!.GetAsync<MessagePage>(HistoryPath(entry.Target, "limit=" + HistoryPaging.FirstPageLimit), token);
            token.ThrowIfCancellationRequested();
            // The cards created for this first page enter with the staggered opening animation; later arrivals use the short one.
            Opening = true; afterFirstRender(() => Opening = false);
            ShowMessages(page.Items);
            HasMore = page.HasMore;
            ScrollToBottom?.Invoke(true);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { if (!token.IsCancellationRequested) { ConnectionError = error.Message; LoadFailed = Messages.Count == 0; } }
        finally { if (!token.IsCancellationRequested) Loading = false; }
    }

    // clone-chat.md: the tab of the open 1-on-1 chat. Null = All; "main"; or a clone id, which is also where the next send goes.
    private string? seat;
    public string? Seat => seat;
    private CloneRef[] SelectedClones => selected is { Target.IsRoom: false, Bot.Clones: { } clones } ? clones : [];
    public bool HasCloneTabs => SelectedClones.Length != 0;
    public ChatSeatTab[] SeatTabs => !HasCloneTabs ? [] : [
        new(null, CoreStrings.CloneChat_All, seat is null),
        new(CloneChat.Main, CoreStrings.CloneChat_Main, seat == CloneChat.Main),
        .. SelectedClones.Select(clone => new ChatSeatTab(clone.CloneId, CloneChat.TabLabel(clone.Number), seat == clone.CloneId))];
    // The composer's line while the tabs are shown.
    public string SendTargetLabel => CoreStrings.CloneChat_SendTo(SelectedClones.FirstOrDefault(clone => clone.CloneId == seat) is { } clone ? CloneChat.TabLabel(clone.Number) : CoreStrings.CloneChat_Main);
    // Every Bot row gets the room's speaker header while the Bot has clones, or a loaded row has a clone seat of its own.
    public bool ShowSpeakers => selected is { Target.IsRoom: false, Bot: not null } && (HasCloneTabs || loadedClone);
    private bool loadedClone; // kept by ShowMessages: every drawn row asks ShowSpeakers
    public string? SpeakerName(TimelineMessage message) => ShowSpeakers ? CloneChat.Speaker(message, selected!.Bot!.Name) : null;
    private void SeatsChanged() { Changed(nameof(Seat)); Changed(nameof(HasCloneTabs)); Changed(nameof(SeatTabs)); Changed(nameof(SendTargetLabel)); Changed(nameof(ShowSpeakers)); }

    public async Task SelectSeatAsync(string? next)
    {
        if (selected is not { Target.IsRoom: false } entry || next == seat) return;
        seat = next; olderRead = null; loadedClone = false;
        selection?.Cancel(); selection?.Dispose();
        selection = connection is null ? new CancellationTokenSource() : CancellationTokenSource.CreateLinkedTokenSource(connection.Token);
        Messages.Clear(); HasMore = false; history.Send("CLEAR"); Changed(nameof(LoadFailed));
        SeatsChanged();
        if (api is not null) await ReadFirstPageAsync(entry, selection.Token);
    }

    private string HistoryPath(ChatTarget target, string query) => target.Path + "/messages?" + query + (!target.IsRoom && seat is { } value ? "&seat=" + value : "");

    // A room's pickable recipients: each member, then that member's clones as <botId>#<cloneId>.
    private IEnumerable<(string Id, string Name)> ReplyChoices(ConversationEntry entry)
    {
        foreach (var id in entry.Room?.MemberIds ?? [])
        {
            var member = MemberEntry(id);
            yield return (id, member?.Name ?? id);
            foreach (var clone in member?.Bot?.Clones ?? []) yield return (CloneChat.Address(id, clone.CloneId), CloneChat.Name(member!.Bot!.Name, clone.Number));
        }
    }

    // After a roster read: a folded clone leaves the tabs (back to All before the next send) and the room picker.
    private async Task<bool> ReconcileSeatsAsync()
    {
        if (selected is not { } entry) return false;
        var choices = ReplyChoices(entry).ToArray();
        if (!choices.Select(choice => choice.Id).SequenceEqual(ReplyMembers.Select(member => member.Id)))
        {
            var ticked = ReplyMembers.Where(member => member.Selected).Select(member => member.Id).ToHashSet();
            ReplyMembers.Clear();
            foreach (var (id, name) in choices) ReplyMembers.Add(new MemberChoice(id, name, ticked.Contains(id)));
            Changed(nameof(ReplyTargetLabel));
        }
        var gone = seat is not null && (!HasCloneTabs || seat != CloneChat.Main && SelectedClones.All(clone => clone.CloneId != seat));
        if (gone) await SelectSeatAsync(null); else SeatsChanged();
        return gone;
    }

    private async Task RefreshMessagesAsync(BellApi current, ChatTarget target, CancellationToken token)
    {
        var activeSelection = selection;
        var last = Received().LastOrDefault()?.Id;
        var page = await current.GetAsync<MessagePage>(HistoryPath(target, "limit=10"), token);
        var after = last is null ? Array.Empty<TimelineMessage>()
            : (await current.GetAsync<MessagePage>(HistoryPath(target, "after=" + Uri.EscapeDataString(last)), token)).Items;
        if (Loading && selected?.Target == target) owedChats.Add(target); // the first page on its way may be older than this change
        if (selected?.Target != target || Loading || api != current || selection != activeSelection) return;
        var merged = Timeline.Merge(Received(), page.Items.Concat(after));
        ShowMessages(merged);
        if (last is null) HasMore = page.HasMore;
        if (page.Items.Length != 0 && (last is null || merged.LastOrDefault()?.Id != last)) ScrollToBottom?.Invoke(false);
        await RereadUnfinishedAsync(current, target, activeSelection, page.Items.Concat(after).Select(message => message.Id).ToHashSet(), token);
    }

    // machine-stream.md "Held unfinished rows are re-read": delivery changes in place, so an unfinished row the base reads did not return is read again with the page that ends just before its successor.
    private async Task RereadUnfinishedAsync(BellApi current, ChatTarget target, CancellationTokenSource? activeSelection, HashSet<string> baseIds, CancellationToken token)
    {
        if (readsById)
        {
            var ids = Received().Where(message => Timeline.IsUnfinished(message) && !baseIds.Contains(message.Id)).Select(message => message.Id).Distinct().Reverse().ToArray();
            if (ids.Length == 0 || await ReadByIdAsync(current, target, activeSelection, ids, token)) return;
            readsById = false;
        }
        var read = new HashSet<string>(baseIds);
        var pages = new List<(TimelineMessage[] Items, string Before)>(); // reach the list in one write after the last read
        // The list's rows with the pages read so far put in.
        List<TimelineMessage> Walk()
        {
            var rows = Received().ToList();
            foreach (var (items, successor) in pages)
            {
                var fresh = new List<TimelineMessage>();
                foreach (var item in items)
                {
                    var at = rows.FindIndex(message => message.Id == item.Id);
                    if (at >= 0) rows[at] = item; else fresh.Add(item);
                }
                var before = rows.FindIndex(message => message.Id == successor);
                if (before >= 0) rows.InsertRange(before, fresh);
            }
            return rows;
        }
        var failed = false;
        foreach (var id in Received().Where(message => Timeline.IsUnfinished(message) && !baseIds.Contains(message.Id)).Select(message => message.Id).ToArray())
        {
            if (failed) break;
            var rows = Walk();
            var cursor = rows.FindIndex(message => message.Id == id) + 1;
            while (!read.Contains(id) && cursor > 0 && cursor < rows.Count)
            {
                var successor = rows[cursor];
                MessagePage older;
                try { older = await current.GetAsync<MessagePage>(HistoryPath(target, "limit=10&before=" + Uri.EscapeDataString(successor.Id) + "&before_at=" + HistoryPaging.BeforeAt(successor.At)), token); }
                catch (Exception) when (!token.IsCancellationRequested) { failed = true; break; } // what was read stays; the next refresh asks again
                if (selected?.Target != target || Loading || api != current || selection != activeSelection) return;
                rows = Walk();
                if (rows.All(message => message.Id != successor.Id)) break;
                var known = rows.Select(message => message.Id).ToHashSet();
                var fresh = older.Items.Count(item => !known.Contains(item.Id));
                read.UnionWith(older.Items.Select(item => item.Id));
                pages.Add((older.Items, successor.Id));
                rows = Walk();
                var before = rows.FindIndex(message => message.Id == successor.Id);
                // New rows: ask again before the row now after it. None: move on, until the cursor was already among the base reads.
                if (fresh != 0) cursor = rows.FindIndex(message => message.Id == id) + 1;
                else if (baseIds.Contains(successor.Id)) break;
                else cursor = before + 1;
            }
        }
        if (pages.Count == 0 || selected?.Target != target || Loading || api != current || selection != activeSelection) return;
        var walked = Walk();
        if (!MessageItem.SameRows(walked, Received())) ShowMessages([.. walked]);
    }

    // read-light.md D7b: one read for the held unfinished rows. False once a server answered without by_ids, until the event stream connects anew.
    private bool readsById = true;
    // False: the server does not know the read.
    private async Task<bool> ReadByIdAsync(BellApi current, ChatTarget target, CancellationTokenSource? activeSelection, string[] ids, CancellationToken token)
    {
        bool Late() => selected?.Target != target || Loading || api != current || selection != activeSelection || Draft?.Sending == true;
        var found = new Dictionary<string, TimelineMessage>();
        foreach (var chunk in ids.Chunk(50))
        {
            RowsByIdResponse answer;
            try { answer = await current.GetAsync<RowsByIdResponse>(HistoryPath(target, string.Join('&', chunk.Select(id => "ids=" + Uri.EscapeDataString(id)))), token); }
            catch (Exception) when (!token.IsCancellationRequested) { break; } // what was read stays; the next refresh asks again
            if (Late()) return true;
            if (!answer.ByIds) return false;
            foreach (var row in answer.Items) found[row.Id] = row;
        }
        if (Late()) return true;
        var rows = Received();
        var replaced = rows.Select(message => found.GetValueOrDefault(message.Id) ?? message).ToArray();
        if (!MessageItem.SameRows(replaced, rows)) ShowMessages(replaced);
        return true;
    }

    // The server history as the list holds it: everything except the local echoes.
    private TimelineMessage[] Received() => Timeline.Expand(Messages.Select(item => item.Message)).Where(message => !PendingSend.IsLocal(message.Id)).ToArray();

    // Mac visibleMessages: puts the list to "received history, then the echoes the history does not have yet", keeping the rows (and their loaded images) that stay.
    internal int ListWrites { get; private set; } // measured by the tests
    private void ShowMessages(TimelineMessage[] received)
    {
        if (selected is not { } entry) return;
        ListWrites++;
        var key = (Server, entry.Target);
        var pending = PendingSend.Reconcile(pendingSends.GetValueOrDefault(key) ?? [], received);
        if (pending.Count == 0) pendingSends.Remove(key); else pendingSends[key] = pending;
        var desired = Timeline.VisibleMachine(PendingSend.Visible(received, pending.Where(item => item.InSeat(seat))));
        var ids = desired.Select(message => message.Id).ToHashSet();
        // Before the rows change, so a row drawn now already knows whether it has a header.
        var cloneRows = desired.Any(CloneChat.HasOwnCloneSeat);
        if (cloneRows != loadedClone) { loadedClone = cloneRows; Changed(nameof(ShowSpeakers)); }
        for (var index = Messages.Count - 1; index >= 0; index--) if (!ids.Contains(Messages[index].Message.Id)) Messages.RemoveAt(index);
        // F89: only a row the list already holds is searched for, so an older page costs its own rows, not rows × page.
        var held = Messages.Select(item => item.Message.Id).ToHashSet();
        for (var index = 0; index < desired.Length; index++)
        {
            if (index < Messages.Count && Messages[index].Message.Id == desired[index].Id) { Messages[index].Update(desired[index]); continue; }
            var existing = !held.Contains(desired[index].Id) ? default : Messages.Select((item, at) => (item, at)).FirstOrDefault(pair => pair.at > index && pair.item.Message.Id == desired[index].Id);
            if (existing.item is null) Messages.Insert(index, new(desired[index]));
            else { Messages.Move(existing.at, index); Messages[index].Update(desired[index]); }
        }
    }
    // before null adds after; after null removes before; both replaces.
    private void ChangePending((string, ChatTarget) key, PendingSend? before, PendingSend? after)
    {
        var list = pendingSends.GetValueOrDefault(key) ?? [];
        var at = before is null ? -1 : list.FindIndex(item => item.Id == before.Id);
        if (after is null) { if (at >= 0) list.RemoveAt(at); } else if (at >= 0) list[at] = after; else list.Add(after);
        if (list.Count == 0) pendingSends.Remove(key); else pendingSends[key] = list;
        if (selected is { } entry && (Server, entry.Target) == key) ShowMessages(Received());
    }
    // Render seam: the owner's message in the first seconds after sending (never sent anywhere).
    internal void ShowEchoForRender(string body, bool accepted)
    {
        var key = (Server, selected!.Target); var echo = new PendingSend(PendingSend.NewId(), body, 0, DateTimeOffset.Now);
        ChangePending(key, null, accepted ? echo with { AcceptedId = "render-accepted" } : echo);
    }

    // One older request at a time (machine-stream.md "History pages of a long stream"): a caller that comes while one is on its way waits for that one.
    // The read does not set Loading, so a background read never turns the send button off.
    // a471-scroll-jump: rows that land above the view must not move it. The app reads its scroll position in OlderRowsAdding and restores it in OlderRowsAdded; both run on the UI thread
    // around the one change, so a scroll the Owner made while the page was on its way is kept (the position read when the request started would undo it).
    public event Action? OlderRowsAdding, OlderRowsAdded;
    private Task? olderRead;
    public Task LoadOlderAsync() => olderRead is { IsCompleted: false } running ? running : olderRead = ReadOlderAsync();
    private async Task ReadOlderAsync()
    {
        if (api is null || selected is null || Received().FirstOrDefault() is not { } first || Loading) return;
        var target = selected.Target;
        var token = selection!.Token;
        try
        {
            var page = await api.GetAsync<MessagePage>(HistoryPath(target, "limit=" + HistoryPaging.OlderPageLimit + "&before=" + Uri.EscapeDataString(first.Id) + "&before_at=" + HistoryPaging.BeforeAt(first.At)), token);
            token.ThrowIfCancellationRequested();
            // Folded rows are drawn again from the whole list, so a run split by the page edge becomes one line.
            var loaded = Received(); var known = loaded.Select(message => message.Id).ToHashSet();
            OlderRowsAdding?.Invoke();
            ShowMessages([.. page.Items.Where(message => !known.Contains(message.Id)), .. loaded]);
            OlderRowsAdded?.Invoke();
            HasMore = page.HasMore;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { if (!token.IsCancellationRequested) ConnectionError = error.Message; }
    }

    // Forward one message of the open conversation to another Bot or room, with an optional comment of the Owner's own. Returns null when it was accepted,
    // else the refusal in plain words (nothing was sent then). The destination's own screen is read again when it is the one open.
    public async Task<string?> ForwardAsync(TimelineMessage message, ChatTarget destination, string comment)
    {
        if (api is null || connection is null || selected is null || !Timeline.IsForwardable(message)) return CoreStrings.Workspace_ForwardAsync_1;
        if (await AiRefusalAsync(destination) is { } unpaid) return unpaid;
        var current = api; var token = connection.Token; var from = selected.Target;
        try { await current.SendAsync(destination, comment.Trim(), [], null, token, forward: new ForwardSource(from.IsRoom ? "room" : "bot", from.Id, message.Id)); }
        catch (BellApiException error) when (error.Status is not null) { return Timeline.ForwardRefusal(error); }
        catch (Exception error) { return (BellApiException.IsResultUnconfirmed(error) ? CoreStrings.Workspace_ForwardAsync_2 : "") + error.Message; }
        if (api == current && selected?.Target == destination) { try { await RefreshAsync(current, token); } catch (OperationCanceledException) when (token.IsCancellationRequested) { } catch (Exception error) { if (api == current) ConnectionError = CoreStrings.Workspace_ForwardAsync_3(error.Message); } }
        return null;
    }

    // Share content from another app to a chosen Bot or room with an optional comment. Returns null when accepted, else the refusal in plain words.
    // It needs no open conversation (the share window has none); an open destination is read again.
    public async Task<string?> ShareAsync(ChatTarget destination, string comment, ShareContent content, ImageAttachment[] images)
    {
        if (api is null || connection is null) return CoreStrings.Workspace_ShareAsync_1;
        if (!content.HasContent(images.Length)) return CoreStrings.Workspace_ShareAsync_2;
        if (await AiRefusalAsync(destination) is { } unpaid) return unpaid;
        var current = api; var token = connection.Token;
        try { await current.SendAsync(destination, comment.Trim(), images, null, token, share: content); }
        catch (BellApiException error) when (error.Status is not null) { return Timeline.ShareRefusal(error); }
        catch (Exception error) { return (BellApiException.IsResultUnconfirmed(error) ? CoreStrings.Workspace_ForwardAsync_2 : "") + error.Message; }
        if (api == current && selected?.Target == destination) { try { await RefreshAsync(current, token); } catch (OperationCanceledException) when (token.IsCancellationRequested) { } catch (Exception error) { if (api == current) ConnectionError = CoreStrings.Workspace_ShareAsync_4(error.Message); } }
        return null;
    }

    public async Task SendAsync()
    {
        if (!CanSend) return;
        var target = selected!.Target;
        // Refused before the draft is touched: the text and attachments stay as typed.
        if (await AiRefusalAsync(target) is { } unpaid) { if (selected?.Target == target) ReportDraftError(unpaid); return; }
        if (!CanSend || selected!.Target != target) return;   // a second press or another conversation while the setup was read
        var current = api!;
        var draft = Draft!;
        draft.Targets = ReplyMembers.Where(item => item.Selected).Select(item => item.Id).ToArray();
        var content = draft.BeginSendContent(); DraftChanged();
        var token = connection!.Token;
        // Mac send(): the message is on screen as 受付確認中 before the server answers; a failure takes it away again and gives the text back.
        var key = (Server, target); var echo = new PendingSend(PendingSend.NewId(), content.Text, content.Images.Length, DateTimeOffset.Now, ReplyTo: content.Quote,
            ToSeat: SelectedClones.FirstOrDefault(clone => clone.CloneId == seat) is { } to ? new("clone", to.CloneId, to.Number) : null);
        ChangePending(key, null, echo);
        if (selected?.Target == target) ScrollToBottom?.Invoke(true);
        try
        {
            var acceptedId = await current.SendAsync(target, content.Text, content.Images, target.IsRoom && content.Targets.Length != 0 ? content.Targets : null, token, content.Quote?.Id, content.Selection, mode: target.IsRoom ? content.Mode : null, cloneId: echo.ToSeat?.CloneId);
            foreach (var image in content.Images) attachmentPreviews.Remove(image);
            if (api == current) ChangePending(key, echo, echo with { AcceptedId = acceptedId });
            draft.CompleteSend(); DraftChanged(); SendAccepted?.Invoke();
        }
        catch (Exception error)
        {
            if (api == current) ChangePending(key, echo, null);
            draft.FailSend(content, (BellApiException.IsResultUnconfirmed(error) ? CoreStrings.Workspace_ForwardAsync_2 : "") + error.Message);
            DraftChanged();
            return;
        }
        try { await RefreshAsync(current, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { if (api == current) ConnectionError = CoreStrings.Workspace_SendAsync_2(error.Message); }
    }

    // Never resent on its own: a stop whose result is unknown is reported as such and the owner decides.
    public async Task StopAsync(string botId, string name)
    {
        if (api is null || connection is null || stoppingBotId is not null) return;
        var current = api; var token = connection.Token;
        stopTarget = botId; stop.Send("STOP"); stopResult = null; Changed(nameof(StopResult)); ActivityChanged();
        try
        {
            var outcome = await current.StopBotAsync(botId, token);
            StopResult = StopNotice.FromOutcome(outcome, name);
        }
        catch (Exception error) { StopResult = StopNotice.FromFailure(error); }
        finally { stop.Send("ANSWERED"); ActivityChanged(); }
        if (api == current) await RefreshManagementAsync();
    }
    public Task StopCurrentAsync() => selected is { Target: { IsRoom: false, Id: var id } } entry ? StopAsync(id, entry.Name) : Task.CompletedTask;
    public void ToggleReplyMember(MemberChoice choice) { choice.Selected = !choice.Selected; Changed(nameof(ReplyTargetLabel)); }
    // Picking default / auto / all drops any chosen members.
    public void SetSendMode(string mode) { foreach (var item in ReplyMembers) item.Selected = false; if (Draft is { } draft) draft.Mode = mode; Changed(nameof(ReplyTargetLabel)); }
    public void ReportDraftError(string message) { if (Draft is { } draft) { draft.Reject(message); DraftChanged(); } }

    public void SaveReplyMembers()
    {
        if (Draft is { } draft) draft.Targets = ReplyMembers.Where(item => item.Selected).Select(item => item.Id).ToArray();
    }

    public void ReportActionError(string? message) => ActionError = message;
    // Render seam: the bottom banner of a live workspace whose update stream ended.
    internal void SetConnectionErrorForRender(string message) => ConnectionError = message;
    public async Task RefreshManagementAsync()
    {
        if (api is null || connection is null) return;
        // A saved profile must not come back from the held texts: the others are dropped, the open one is read again.
        foreach (var id in profiles.Keys.Where(id => id != selected?.Target.Id).ToArray()) profiles.Remove(id);
        try { await RefreshAsync(api, connection.Token); await ReadProfileAsync(); }
        catch (Exception error) { ActionError = CoreStrings.Workspace_RefreshManagementAsync_1(error.Message); }
    }
    // F71: the profile texts of the members opened so far; the list read leaves them out, so every later list row takes them from here.
    private readonly Dictionary<string, BotSettings> profiles = [];
    private static ConversationEntry WithProfile(ConversationEntry entry, BotSettings texts) =>
        entry with { Bot = entry.Bot! with { ProfileText = texts.ProfileText, Personality = texts.Personality, SpeechStyle = texts.SpeechStyle, Role = texts.Role } };

    // Reads the open member when its texts are missing or held from an earlier read; an older server sends them in the list, so nothing is asked.
    private async Task ReadProfileAsync()
    {
        if (api is not { } current || selection is null || selected is not { Bot: { } bot, Target: var target } || bot.ProfileLoaded && !profiles.ContainsKey(bot.Id)) return;
        var token = selection.Token;
        try
        {
            var texts = (await current.GetAsync<BotSettingsResponse>(target.Path + "?avatar=omit", token)).Bot;
            var at = all.FindIndex(item => item.Target == target);
            if (api != current || token.IsCancellationRequested || at < 0) return;
            profiles[target.Id] = texts;
            var row = WithProfile(all[at], texts);
            if (row != all[at]) all[at] = row;
            if (ReferenceEquals(selected, all[at])) return;
            selected = all[at];
            Filter();
            Changed(nameof(Selected)); Changed(nameof(Profile));
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { if (api == current && !token.IsCancellationRequested) ActionError = error.Message; }
    }

    // Mac requestBotDeletion / confirmBotDeletion: DELETE answers 202 (accepted only). The member counts as deleting until a list read no longer has it.
    private readonly HashSet<string> pendingBotDeletions = [];
    public bool BotDeletionPending(string id) => pendingBotDeletions.Contains(id);
    // Render seam: the state a 202 from DELETE leaves while the member is still listed.
    public void SetBotDeletionPendingForRender(string id) { pendingBotDeletions.Add(id); RosterChanged?.Invoke(); }
    public bool HasBot(string id) => all.Any(entry => entry.Target == new ChatTarget(id, false));
    // a480: PATCH /api/bots/:id {pinned}; the roster is read again so the order comes from the server's pinnedAt. A failed read-back is reported, never a failed pin.
    public async Task SetPinnedAsync(string id, bool pinned)
    {
        await Management.SetPinnedAsync(id, pinned, ConnectionToken);
        await RefreshManagementAsync();
    }
    public async Task SetRoomPinnedAsync(string id, bool pinned)
    {
        await Management.SetRoomPinnedAsync(id, pinned, ConnectionToken);
        await RefreshManagementAsync();
    }
    public async Task RequestBotDeletionAsync(string id)
    {
        await Management.DeleteBotAsync(id, ConnectionToken);
        if (HasBot(id)) { pendingBotDeletions.Add(id); RosterChanged?.Invoke(); }
    }
    // A read only. Throws when the list cannot be read; the caller keeps the member as pending then.
    public async Task<bool> ConfirmBotDeletionAsync(string id)
    {
        if (api is null || connection is null) throw new BellApiException(CoreStrings.Workspace_connectionStatus_1);
        await RefreshAsync(api, connection.Token);
        return !HasBot(id);
    }
    private readonly Dictionary<(string, string), AvatarImageSession> imageSessions = [];
    // One per member and server: a selection kept after an unconfirmed save outlives the inspector and its sheet (Mac store.profileImageDrafts).
    public AvatarImageSession ImageSession(string botId) { if (!imageSessions.TryGetValue((Server, botId), out var session)) imageSessions[(Server, botId)] = session = new(); return session; }
    public string? AvatarVersion(string botId, AvatarVariant variant) => all.FirstOrDefault(entry => entry.Target == new ChatTarget(botId, false))?.Bot is { } bot ? variant == AvatarVariant.Small ? bot.AvatarVersion : bot.AvatarLargeVersion : null;
    // Unlike RefreshManagementAsync this throws: the image save flow must know whether the roster caught up.
    public Task RefreshForImageAsync() => api is null || connection is null ? Task.CompletedTask : RefreshAsync(api, connection.Token);
    public Task<TImage> AvatarAsync(string url)
    {
        if (avatars.TryGetValue(url, out var existing) && !existing.IsFaulted && !existing.IsCanceled) return existing;
        async Task<TImage> Load() => await codec.DecodeAsync(await (api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1)).ImageAsync(url, ConnectionToken));
        var task = Load(); avatars[url] = task; return task;
    }
    public async Task AttachFilesAsync(string[] paths)
    {
        if (Draft is not { } draft) return;
        if (draft.Attaching) { ActionError = CoreStrings.Workspace_AttachFilesAsync_1; return; }
        var key = (Server, selected!.Target);
        draft.Attaching = true; ActionError = null; DraftChanged();
        try
        {
            var loaded = new List<(ImageAttachment Data, TImage? Preview)>();
            foreach (var path in paths) loaded.Add(await codec.ReadAsync(path));
            if (!drafts.TryGetValue(key, out var current) || current != draft) return;
            foreach (var image in loaded) { attachmentPreviews[image.Data] = image.Preview!; draft.Attachments.Add(image.Data); }
        }
        catch (Exception error) { ActionError = CoreStrings.Workspace_AttachFilesAsync_2(error.Message); }
        finally { draft.Attaching = false; DraftChanged(); }
    }
    public void AttachClipboardImage(TImage bitmap)
    {
        if (Draft is not { } draft) return;
        if (draft.Attaching) { ActionError = CoreStrings.Workspace_AttachFilesAsync_1; return; }
        var (png, previewImage) = codec.Pasted(bitmap);
        var data = new ImageAttachment(CoreStrings.Workspace_AttachClipboardImage_2, "image/png", png);
        attachmentPreviews[data] = previewImage; draft.Attachments.Add(data); DraftChanged();
    }
    public void RemoveAttachment(ImageAttachment image)
    {
        if (Draft?.Attachments.Remove(image) == true) attachmentPreviews.Remove(image);
        DraftChanged();
    }
    public async Task ExportAsync(string path)
    {
        if (api is null || selected is null) return;
        ActionError = null;
        try { await api.ExportAsync(selected.Target, path, connection!.Token); }
        catch (Exception error) { ActionError = CoreStrings.Workspace_ExportAsync_1(error.Message); }
    }
    public async Task<byte[]> ImageAsync(string path, CancellationToken token)
    {
        if (preview) return PreviewImagePng.ToArray();
        return await (api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1)).ImageAsync(path, token);
    }
    // The preview's 2x2 lilac/sand checker as PNG (was encoded from a WPF bitmap; now fixed bytes so Core stays UI-free).
    private static readonly byte[] PreviewImagePng = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 2, 0, 0, 0, 2, 8, 6, 0, 0, 0, 114, 182, 13, 36, 0, 0, 0, 22, 73, 68, 65, 84, 120, 156, 99, 120, 54, 109, 203, 255, 105, 251, 46, 253, 103, 0, 17, 32, 14, 0, 112, 66, 12, 169, 254, 53, 102, 152, 0, 0, 0, 0, 73, 69, 78, 68, 174, 66, 96, 130];
    // A null submission declines the request: that starts no AI use. A terminal-key request has no Bot and is not AI use.
    public async Task<SecretRequest> FinishSecretAsync(string id, SecretSubmission? submission, string? botId = null)
    {
        if (submission is not null && botId is not null) await EnsureAiAsync(botId);
        return await (api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1)).FinishSecretAsync(id, submission, connection!.Token);
    }
    public async Task<OnePasswordKey[]?> SecretKeysAsync(string id) => await new SecretRequestApi(api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1)).KeysAsync(id, connection!.Token);
    // The stored raw line of an entry whose text was cut (machine-stream.md).
    public async Task<string> MachineLineAsync(string botId, int seq) => (await (api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1)).GetAsync<MachineLine>($"/api/bots/{Uri.EscapeDataString(botId)}/machine-events/{seq}", connection!.Token)).Line;
    public Task<Uri> WorkspacePanelAsync(string? botId, string? path, CancellationToken token = default, string? roomId = null, bool hostClose = false) => (api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1)).WorkspacePanelAsync(botId, path, token, roomId, hostClose);
    public async Task<MachineRequest> AnswerSeatRequestAsync(string id, MachineAnswer[]? answers, string? decision, string? botId = null) { await EnsureAiAsync(botId); return await (api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1)).AnswerSeatRequestAsync(id, answers, decision, connection!.Token); }
    public async Task<OwnerQuestion> AnswerAsync(string id, string? choice, string? text, string? botId = null) { await EnsureAiAsync(botId); return await (api ?? throw new BellApiException(CoreStrings.Workspace_connectionStatus_1)).AnswerAsync(id, choice, text, connection!.Token); }
    public void ReturnToProfile()
    {
        screenCancellation?.Cancel(); screenCancellation?.Dispose(); screenCancellation = null; screenInput?.Retire(); screenInput = null; ScreenVisible = false;
    }
    // Mac BotScreenView.refreshScreen: the full history once (?history=1), then the screen tail every second joined onto it.
    // A failed read ends the polling and shows its error; the owner opens the screen again to start over. Nothing is retried.
    public async Task OpenScreenAsync()
    {
        ReturnToProfile();
        if (selected is not { Target.IsRoom: false } entry || api is null) return;
        var current = api;
        screenCancellation = CancellationTokenSource.CreateLinkedTokenSource(ViewToken);
        var token = screenCancellation.Token;
        var input = screenInput = new ScreenInputModel(current, entry.Target.Id, ScreenFailureReport);
        var firstRead = screenFirstRead = new(TaskCreationOptions.RunContinuationsAsynchronously);
        SetScreen("", false, null, false); Changed(nameof(ScreenInput)); ScreenVisible = true;
        var path = entry.Target.Path + "/screen";
        var scrollback = new ScreenScrollback(); var loadedHistory = false;
        try
        {
            while (!token.IsCancellationRequested)
            {
                var started = System.Diagnostics.Stopwatch.StartNew();
                if (!ScreenReading) { await Task.Delay(TimeSpan.FromSeconds(1), token); continue; }   // F15: the window is minimized
                try
                {
                    // F15: a machine seat's screen is read once (as the Mac); only its pending approval keeps polling.
                    if (!(loadedHistory && screenMachine))
                    {
                        var result = await current.GetAsync<ScreenResponse>(loadedHistory ? path : path + "?history=1", token);
                        token.ThrowIfCancellationRequested();
                        string next;
                        if (loadedHistory) next = scrollback.Merge(result.Screen);
                        else { scrollback.Start(result.Screen); next = result.Screen; loadedHistory = true; }
                        SetScreen(next, result.Online, null, result.Machine);
                    }
                    await input.RefreshApprovalAsync(token);
                    firstRead.TrySetResult();
                }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
                // BellApi has already raised AuthenticationRequired (the login button); the screen just stops.
                catch (BellApiException error) when (error.RequiresLogin) { firstRead.TrySetResult(); break; }
                // A transient failure (timeout, 5xx, seat restart) must not freeze an open screen: show it, read again next tick; the next 200 clears it.
                catch (Exception error) { SetScreen(screenRaw, screenOnline, error.Message, screenMachine); firstRead.TrySetResult(); }
                // Reads never overlap: the next starts one second after the previous started, at once after a slow answer.
                var wait = TimeSpan.FromSeconds(1) - started.Elapsed;
                if (wait > TimeSpan.Zero) await Task.Delay(wait, token);
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    public async Task ReconnectAsync() { if (api is not null) await ConnectAsync(Server); }
    public void SignOut()
    {
        connection?.Cancel(); selection?.Cancel(); api?.ClearCache(); ReturnToProfile(); ready = false; selected = null; stop.Send("RESET"); stopResult = null; history.Send("CLEAR"); terminals = null;
        all.Clear(); profiles.Clear(); queue = []; Entries.Clear(); Messages.Clear(); ReplyMembers.Clear(); drafts.Clear(); pendingSends.Clear(); attachmentPreviews.Clear(); avatars.Clear(); thumbnails.Clear(); thumbnailOrder.Clear(); Owner = null; OwnerName = CoreStrings.Approvals_HistoryRows_1; AccountsBanner = ""; Changed(nameof(AccountsBanner));
        HasMore = false; Loading = false; ConnectionError = ActionError = null; NeedsLogin = AuthMode == "cloudflare" || SessionLoginRequired; ConnectionStatus = CoreStrings.Workspace_SignOut_2;
        foreach (var name in new[] { nameof(Connected), nameof(Selected), nameof(HasSelection), nameof(IsRoom), nameof(Title), nameof(Profile), nameof(OwnerName), nameof(OnlineSummary), nameof(ActivityText), nameof(HasActivity), nameof(ActivityRows), nameof(StopEnabled), nameof(CurrentBotCanStop), nameof(StopResult), nameof(LoadFailed), nameof(ReplyTargetLabel), nameof(CanShowScreen) }) Changed(name);
        DraftChanged();
    }
    public void LoadPreview()
    {
        preview = true;
        all = [new(new("preview", false), CoreStrings.Workspace_LoadPreview_1, CoreStrings.Workspace_LoadPreview_2, DateTimeOffset.Now,
            new Bot { Id = "preview", Name = CoreStrings.Workspace_LoadPreview_1, DisplayName = CoreStrings.Workspace_LoadPreview_1, Online = true, Position = CoreStrings.Workspace_LoadPreview_5, ProfileText = CoreStrings.Workspace_LoadPreview_6, Role = CoreStrings.Workspace_LoadPreview_7 }, null,
            SeatApproval: new SeatApproval { Id = "sa-preview-0000000000000000-1", BotId = "preview", BotName = CoreStrings.Workspace_LoadPreview_1, Harness = "codex", Tool = "Bash", Command = "git push --force origin main", Reason = CoreStrings.Workspace_LoadPreview_9, Since = DateTimeOffset.Now })];
        seatApprovals = all.Select(entry => entry.SeatApproval).OfType<SeatApproval>().ToArray(); SeatApprovalsChanged?.Invoke();        Filter(); ConnectionStatus = CoreStrings.Workspace_LoadPreview_10;
    }
    private static TimelineMessage[] PreviewMessages() => [
        new() { Id = "preview1", At = DateTimeOffset.Now, Direction = "outgoing", Message = CoreStrings.Workspace_PreviewMessages_1 },
        new() { Id = "preview2", At = DateTimeOffset.Now, Direction = "incoming", Message = CoreStrings.Workspace_PreviewMessages_2, Image = true, ImageUrls = ["/api/message-images/user/preview.png"] },
        new() { Id = "preview-secret", At = DateTimeOffset.Now, SecretRequest = new() { Id = "preview-secret", BotId = "preview", ToolId = "test", Label = CoreStrings.Workspace_PreviewMessages_3, Message = CoreStrings.Workspace_LoadPreview_6, Status = "pending" } },
        new() { Id = "preview-question", At = DateTimeOffset.Now, OwnerQuestion = new() { Id = "preview-question", BotId = "preview", Question = CoreStrings.Workspace_PreviewMessages_5, Options = [CoreStrings.Workspace_PreviewMessages_6, CoreStrings.Workspace_PreviewMessages_7], AllowOther = true, Status = "open" } }
    ];
    public void Dispose() { ReturnToProfile(); connection?.Cancel(); selection?.Cancel(); connection?.Dispose(); selection?.Dispose(); api?.Dispose(); api = null; profiles.Clear(); attachmentPreviews.Clear(); avatars.Clear(); drafts.Clear(); }
}

public sealed record ActivityRow(string Text, string? StopBotId, string Name, bool Stopping) { public string StopLabel => Stopping ? CoreStrings.Workspace_StopLabel_1 : CoreStrings.StoreAccount_StopAllOthersConfirm_1; }
public sealed record AttachmentPreview<TImage>(ImageAttachment Data, TImage Preview, int Number = 0) { public string Name => Data.Name; public string RemoveLabel => CoreStrings.Workspace_RemoveLabel_1(Number); }

public sealed class MemberChoice(string id, string name, bool selected)
{
    public string Id { get; } = id;
    public string Name { get; } = name;
    public bool Selected { get; set; } = selected;
}

/// <summary>The list reads of one refresh. An event names the ones it changed; everything else reads all of them.</summary>
[Flags]
public enum EventLists { None = 0, Bots = 1, Rooms = 2, Queue = 4, Owner = 8, Banner = 16, SeatApprovals = 32, All = 63 }

/// <summary>Which lists a server event asks for (src/http-events.mjs: all, topics, botIds, roomIds). The Apple app follows the same table (AppStore.applyTargetedEvent).</summary>
public static class EventListRule
{
    public static EventLists For(JsonElement item)
    {
        // all:true, no topic, or a shape this client does not know: everything, as before.
        if (item.ValueKind != JsonValueKind.Object || !item.TryGetProperty("all", out var all) || all.ValueKind != JsonValueKind.False
            || !item.TryGetProperty("topics", out var topics) || topics.ValueKind != JsonValueKind.Array || topics.GetArrayLength() == 0) return EventLists.All;
        bool Named(string name) => item.TryGetProperty(name, out var ids) && ids.ValueKind == JsonValueKind.Array && ids.GetArrayLength() > 0;
        var bots = Named("botIds") ? EventLists.Bots : EventLists.None; var rooms = Named("roomIds") ? EventLists.Rooms : EventLists.None;
        var lists = EventLists.None;
        foreach (var topic in topics.EnumerateArray())
            switch (topic.ValueKind == JsonValueKind.String ? topic.GetString() : null)
            {
                case "timeline" or "requests" or "questions": lists |= bots | rooms; break;
                // The working mark of a row is drawn from the Bot's currentWork.
                case "queue": lists |= EventLists.Queue | bots; break;
                case "bots" or "job-titles": lists |= EventLists.Bots; break;
                case "rooms": lists |= EventLists.Rooms; break;
                case "owner": lists |= EventLists.Owner; break;
                // The server names an accounts change "settings"; the banner is its only list here.
                case "settings": lists |= EventLists.Banner; break;
                case "seat_approvals": lists |= EventLists.SeatApprovals; break;
                default: return EventLists.All;
            }
        return lists;
    }

    /// <summary>The conversations an event changed (AppStore.applyTargetedEvent). Null: any of them may have.</summary>
    public static ChatTarget[]? ChatsFor(JsonElement item)
    {
        if (For(item) == EventLists.All) return null;
        if (!item.GetProperty("topics").EnumerateArray().Any(topic => topic.ValueKind == JsonValueKind.String && topic.GetString() is "timeline" or "queue" or "requests" or "questions")) return [];
        IEnumerable<ChatTarget> Named(string name, bool room) => item.TryGetProperty(name, out var ids) && ids.ValueKind == JsonValueKind.Array
            ? ids.EnumerateArray().Where(id => id.ValueKind == JsonValueKind.String).Select(id => new ChatTarget(id.GetString()!, room)) : [];
        return [.. Named("botIds", false), .. Named("roomIds", true)];
    }
}
