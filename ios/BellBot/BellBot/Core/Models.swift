import Combine
import Foundation

/// conversation clone-chat.md: an addressable clone of a Bot (`GET /api/bots` `clones[]`).
struct CloneRef: Decodable, Equatable, Identifiable {
    let cloneId: String
    var number: Int? = nil
    var id: String { cloneId }
    var label: String { number.map { String(localized: "分身\($0)") } ?? String(localized: "分身") }
}

/// Owner ↔ clone chat: the tab is nil (all), `main`, or a clone id.
enum CloneChat {
    static func address(_ botId: String, _ cloneId: String) -> String { "\(botId)#\(cloneId)" }
    static func botId(of address: String) -> String { String(address.prefix { $0 != "#" }) }
    /// Appended to a direct history read.
    static func query(_ tab: String?) -> String { tab.map { "&seat=\($0)" } ?? "" }
    /// Only a clone tab addresses a clone; all and 本体 send to main.
    static func sendCloneId(_ tab: String?, clones: [CloneRef]) -> String? { clones.first { $0.cloneId == tab }?.cloneId }
    /// A tab whose clone is gone returns to all.
    static func tab(_ tab: String?, clones: [CloneRef]) -> String? { tab == "main" || clones.contains { $0.cloneId == tab } ? tab : nil }
    /// Room targets without clones that are gone.
    static func targets(_ targets: Set<String>, clones: [String: [CloneRef]]) -> Set<String> {
        targets.filter { target in !target.contains("#") || clones[botId(of: target)]?.contains { address(botId(of: target), $0.cloneId) == target } == true }
    }
}

/// Active clones (work-graph behavior-spec.md): the main seat plus its clones; nil when nothing clone-related is drawn.
enum CloneCount {
    static func total(_ activeCloneCount: Int?) -> Int? { activeCloneCount.flatMap { $0 > 0 ? $0 + 1 : nil } }
}

struct Bot: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let displayName: String
    /// Room bubble header: `name（担当）`, or the name alone without an assignment (conversation.md).
    var roomSenderName: String {
        let duty = position.trimmingCharacters(in: .whitespacesAndNewlines)
        return duty.isEmpty ? name : "\(name)（\(duty)）"
    }
    let harness: String
    let model: String
    let reasoningEffort: String
    let fastMode: Bool
    var interactionMode: String = "default"
    var runtimeMode: String = "turbo"
    /// nil = this BellTeam predates the lock (a311); the editor then hides the switch.
    var configurationLocked: Bool? = nil
    let color: String
    var profileText: String
    var personality: String
    var speechStyle: String
    /// false: the list left the four texts out (profile=omit). They read as "" but mean "not loaded", never blank.
    var profileLoaded = true
    /// 担当 (assignment). The server sends the same value as position; assignment wins when both are present.
    let position: String
    var jobTitleId: String? = nil
    var jobTitle: JobTitleRef? = nil
    var role: String
    var avatar: String
    var avatarVersion: String? = nil
    var avatarLargeVersion: String? = nil
    var deleting: Bool? = nil
    let online: Bool
    let recent: RecentMessage?
    var currentWork: CurrentWork? = nil
    var account: BotAccount? = nil
    /// members C1. nil = this BellTeam's member DTO predates the fields; "" = runs inside this BellTeam.
    var terminalId: String? = nil
    var projectRoot: String? = nil
    /// remote-seat.md "Launch notice" (#892). nil = no notice, an older body, or a malformed value.
    var seatLaunch: SeatLaunch? = nil
    /// execution limit-wait.md. nil = not waiting for a usage limit, an older body, or a malformed value.
    var limitWait: LimitWait? = nil
    /// execution configuration-requests.md "Application view". nil = no record, an older body, or a malformed value.
    var configurationApplication: ConfigurationApplication? = nil
    /// Read-only; set only for a member still on a retired harness (a365). Never sent back in a PATCH.
    var harnessNotice: String? = nil
    /// a480: ISO time the Owner pinned this member (members/profiles.md). nil = not pinned, or a body that predates pins.
    var pinnedAt: String? = nil
    var isPinned: Bool { pinnedAt != nil }
    /// Set only while the member runs on a rate-limit fallback step. nil = not in fallback, an older body, or a malformed value.
    var activeFallback: ActiveFallback? = nil
    /// Addressable clones. nil = none, or a body that predates them.
    var clones: [CloneRef]? = nil
    /// seat-clones SC6. nil = no clones, or a body that predates them.
    var activeCloneCount: Int? = nil

    /// Catalog display name of `model` (members/profiles.md "Model pill display label"). nil = unknown or an older body.
    var modelLabel: String? = nil

    /// Composer model pill text: the fallback model and effort while in fallback, else the configured ones.
    var modelPillText: String {
        let label = activeFallback.map(\.modelLabel) ?? modelLabel
        let model = label.flatMap { $0.isEmpty ? nil : $0 } ?? activeFallback?.model ?? self.model
        let effort = activeFallback.map { $0.reasoningEffort ?? "" } ?? reasoningEffort
        return (model.isEmpty ? String(localized: "既定モデル") : model) + (effort.isEmpty ? "" : " · \(EffortText.label(effort))")
    }
}

struct ActiveFallback: Decodable, Equatable {
    let harness: String
    let model: String
    var reasoningEffort: String? = nil
    var modelLabel: String? = nil
}

/// Bot `limitWait`: the member waits for a usage limit. `resetAt` (ISO) is when it can be used again, if known.
struct LimitWait: Decodable, Equatable {
    var resetAt: String?

    /// The line under the name, in the app's language and the device's time zone. The date is shown: a wait can last days.
    var line: String {
        guard let date = resetAt.flatMap(BellDate.parse) else { return String(localized: "利用上限で待っています") }
        let at = date.formatted(Date.FormatStyle(date: .abbreviated, time: .shortened).locale(AppLanguage.locale))
        return String(localized: "利用上限で待っています。\(at)から使えます")
    }
}

extension Array where Element == Room {
    /// Pinned rooms first by pinnedAt (then id), the rest keep their order.
    func pinnedFirst() -> [Room] {
        filter(\.isPinned).sorted { ($0.pinnedAt ?? "", $0.id) < ($1.pinnedAt ?? "", $1.id) } + filter { !$0.isPinned }
    }
}

extension Array where Element == Bot {
    /// Pinned members first by pinnedAt (then id), the rest keep their order (the members contract's order rule).
    func pinnedFirst() -> [Bot] {
        filter(\.isPinned).sorted { ($0.pinnedAt!, $0.id) < ($1.pinnedAt!, $1.id) } + filter { !$0.isPinned }
    }
}

/// What happened to the last settings change of a running member (`pending` | `accepted` | `failed`). Both fields are optional;
/// a field of the wrong type reads as absent.
struct ConfigurationApplication: Decodable, Equatable {
    var state: String?
    var message: String?

    private enum CodingKeys: String, CodingKey { case state, message }

    init(state: String? = nil, message: String? = nil) { self.state = state; self.message = message }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        state = try? c.decodeIfPresent(String.self, forKey: .state)
        message = try? c.decodeIfPresent(String.self, forKey: .message)
    }

    /// The member editor's status line, worded as the Web editor's `renderBotConfigurationStatus`. nil for a new member
    /// and for a `failed` record without a message.
    static func line(for bot: Bot?) -> String? {
        guard let bot else { return nil }
        switch bot.configurationApplication?.state {
        case "pending": return String(localized: "現在の作業が終わった後に設定を反映します。適用はまだ確認できていません。")
        case "failed": return bot.configurationApplication?.message.flatMap { $0.isEmpty ? nil : $0 }
        case "accepted": return String(localized: "CLIが設定変更を受け付けました。")
        default: return bot.online ? String(localized: "保存した希望設定です。稼働中のCLIへの適用は未確認です。") : String(localized: "次回の起動に使う希望設定です。")
        }
    }

    /// SF Symbol in front of the line (Root 2026-11-10): pending = clock, accepted = check, failed = warning; nil = plain line.
    static func symbol(for bot: Bot?) -> String? {
        switch bot?.configurationApplication?.state {
        case "pending": return "clock"
        case "accepted": return "checkmark.circle.fill"
        case "failed": return "exclamationmark.triangle.fill"
        default: return nil
        }
    }
}

// 名前の下の1行。文言はWebのworkLabelと同じにする。
struct CurrentWork: Decodable, Equatable {
    let state: String?
    let summary: String?
    let summaryStatus: String?

    static func label(_ work: CurrentWork?) -> String {
        switch (work?.state, work?.summaryStatus) {
        case ("working", "current"): return work?.summary ?? String(localized: "作業中・要約未設定")
        case ("working", "stale"): return String(localized: "作業中・要約期限切れ")
        case ("working", _): return String(localized: "作業中・要約未設定")
        case ("idle", _): return String(localized: "待機中")
        default: return String(localized: "仕事状況を未取得")
        }
    }
}

extension Bot {
    /// 一覧の仕事中の印。Web・相関図と同じくcurrentWorkだけで決め、配達の列からは作らない。
    var isWorking: Bool { currentWork?.state == "working" }
}

// 一覧は画像本体を省いてよい（画像は版付きの個別URLから取る）。`avatar`が無ければ空として読む。
// 拡張に置き、メンバーごとの初期化子は残す。
extension Bot {
    private enum CodingKeys: String, CodingKey {
        case id, name, displayName, harness, model, reasoningEffort, fastMode, interactionMode, runtimeMode, configurationLocked, color, profileText, personality
        case speechStyle, position, assignment, jobTitleId, jobTitle, role, avatar, avatarVersion, avatarLargeVersion, deleting, online, recent, currentWork, account
        case terminalId, projectRoot, seatLaunch, limitWait, configurationApplication, harnessNotice, pinnedAt, activeFallback, clones, activeCloneCount, modelLabel
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        displayName = try c.decode(String.self, forKey: .displayName)
        harness = try c.decode(String.self, forKey: .harness)
        model = try c.decode(String.self, forKey: .model)
        reasoningEffort = try c.decode(String.self, forKey: .reasoningEffort)
        fastMode = try c.decode(Bool.self, forKey: .fastMode)
        interactionMode = try c.decodeIfPresent(String.self, forKey: .interactionMode) ?? "default"
        runtimeMode = try c.decodeIfPresent(String.self, forKey: .runtimeMode) ?? "turbo"
        configurationLocked = try c.decodeIfPresent(Bool.self, forKey: .configurationLocked)
        color = try c.decode(String.self, forKey: .color)
        profileLoaded = c.contains(.profileText)
        profileText = try c.decodeIfPresent(String.self, forKey: .profileText) ?? ""
        personality = try c.decodeIfPresent(String.self, forKey: .personality) ?? ""
        speechStyle = try c.decodeIfPresent(String.self, forKey: .speechStyle) ?? ""
        position = try c.decodeIfPresent(String.self, forKey: .assignment) ?? c.decode(String.self, forKey: .position)
        jobTitleId = try? c.decodeIfPresent(String.self, forKey: .jobTitleId)
        jobTitle = try? c.decodeIfPresent(JobTitleRef.self, forKey: .jobTitle)
        role = try c.decodeIfPresent(String.self, forKey: .role) ?? ""
        avatar = try c.decodeIfPresent(String.self, forKey: .avatar) ?? ""
        avatarVersion = try c.decodeIfPresent(String.self, forKey: .avatarVersion)
        avatarLargeVersion = try c.decodeIfPresent(String.self, forKey: .avatarLargeVersion)
        deleting = try c.decodeIfPresent(Bool.self, forKey: .deleting)
        online = try c.decode(Bool.self, forKey: .online)
        recent = try c.decodeIfPresent(RecentMessage.self, forKey: .recent)
        currentWork = try c.decodeIfPresent(CurrentWork.self, forKey: .currentWork)
        account = try c.decodeIfPresent(BotAccount.self, forKey: .account)
        terminalId = try c.decodeIfPresent(String.self, forKey: .terminalId)
        projectRoot = try c.decodeIfPresent(String.self, forKey: .projectRoot)
        // A malformed notice must not break the member list: read it as absent.
        seatLaunch = try? c.decodeIfPresent(SeatLaunch.self, forKey: .seatLaunch)
        limitWait = try? c.decodeIfPresent(LimitWait.self, forKey: .limitWait)
        configurationApplication = try? c.decodeIfPresent(ConfigurationApplication.self, forKey: .configurationApplication)
        harnessNotice = try? c.decodeIfPresent(String.self, forKey: .harnessNotice)
        pinnedAt = try? c.decodeIfPresent(String.self, forKey: .pinnedAt)
        activeFallback = try? c.decodeIfPresent(ActiveFallback.self, forKey: .activeFallback)
        clones = try? c.decodeIfPresent([CloneRef].self, forKey: .clones)
        activeCloneCount = try? c.decodeIfPresent(Int.self, forKey: .activeCloneCount)
        modelLabel = try? c.decodeIfPresent(String.self, forKey: .modelLabel)
    }
}

/// The four texts of `GET /api/bots/:id`; the list leaves them out.
struct BotProfileTexts: Decodable, Equatable {
    let profileText: String
    let personality: String
    let speechStyle: String
    let role: String
}

extension Bot {
    func with(_ texts: BotProfileTexts) -> Bot {
        var bot = self
        bot.profileText = texts.profileText
        bot.personality = texts.personality
        bot.speechStyle = texts.speechStyle
        bot.role = texts.role
        bot.profileLoaded = true
        return bot
    }

    /// A later list read must not wipe texts already loaded.
    func keepingTexts(of held: Bot?) -> Bot {
        guard !profileLoaded, let held, held.profileLoaded else { return self }
        return with(BotProfileTexts(profileText: held.profileText, personality: held.personality,
                                    speechStyle: held.speechStyle, role: held.role))
    }
}

extension Room {
    private enum CodingKeys: String, CodingKey {
        case id, name, purpose, defaultBotId, memberIds, avatar, avatarVersion, recent, summary, pinned, pinnedAt, online, working
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        purpose = try c.decode(String.self, forKey: .purpose)
        defaultBotId = try c.decodeIfPresent(String.self, forKey: .defaultBotId)
        memberIds = try c.decode([String].self, forKey: .memberIds)
        avatar = try c.decodeIfPresent(String.self, forKey: .avatar) ?? ""
        avatarVersion = try c.decodeIfPresent(String.self, forKey: .avatarVersion)
        recent = try c.decodeIfPresent(RecentMessage.self, forKey: .recent)
        summary = try? c.decodeIfPresent(RoomSummary.self, forKey: .summary)
        pinned = try? c.decodeIfPresent(Bool.self, forKey: .pinned)
        pinnedAt = try? c.decodeIfPresent(String.self, forKey: .pinnedAt)
        online = try? c.decodeIfPresent(Bool.self, forKey: .online)
        working = try? c.decodeIfPresent(Bool.self, forKey: .working)
    }
}

extension Owner {
    private enum CodingKeys: String, CodingKey {
        case name, profile, avatar, avatarVersion, xUrl, githubUrl, links, language
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        profile = try c.decode(String.self, forKey: .profile)
        avatar = try c.decodeIfPresent(String.self, forKey: .avatar) ?? ""
        avatarVersion = try c.decodeIfPresent(String.self, forKey: .avatarVersion)
        xUrl = try c.decode(String.self, forKey: .xUrl)
        githubUrl = try c.decode(String.self, forKey: .githubUrl)
        links = try c.decode([OwnerLink].self, forKey: .links)
        language = try c.decodeIfPresent(String.self, forKey: .language)
    }
}

struct RoomSummary: Decodable, Equatable { let text: String }

struct Room: Decodable, Identifiable, Equatable {
    let id: String
    let name: String
    let purpose: String
    let memberIds: [String]
    var avatar: String
    var avatarVersion: String? = nil
    let recent: RecentMessage?
    /// Room v2: the default recipient. Older servers send none; the first member is then the default.
    var defaultBotId: String? = nil
    /// The newest work summary among the members. Optional: older servers send none.
    var summary: RoomSummary? = nil
    /// Room pins (conversation/rooms.md). nil = a server without room pins: no pin action is offered.
    var pinned: Bool? = nil
    var pinnedAt: String? = nil
    var isPinned: Bool { pinned == true }
    /// Running state, sent by `GET /api/rooms` only. Used until the member list is read.
    var online: Bool? = nil
    var working: Bool? = nil
    /// The member list's lamp predicate over this room's members, those being deleted left out.
    func presence(bots: [Bot]) -> (online: Bool, working: Bool) {
        guard !bots.isEmpty else { return (online ?? false, working ?? false) }
        let members = bots.filter { memberIds.contains($0.id) && $0.deleting != true }
        return (members.contains(where: \.online), members.contains(where: \.isWorking))
    }
    /// Display only: a room with no avatar of its own shows the default Bot's; settings still see `avatar` as unset.
    func displayAvatar(bots: [Bot]) -> String {
        if !avatar.isEmpty || !(avatarVersion ?? "").isEmpty { return avatar } // a custom image still loading is not "unset"
        return defaultBotId.flatMap { id in bots.first { $0.id == id }?.avatar } ?? ""
    }
    var defaultMemberId: String? { defaultBotId.flatMap { memberIds.contains($0) ? $0 : nil } ?? memberIds.first }
    /// The default recipient picker's caption, naming the chosen member's position.
    static func defaultRecipientNote(position: String?) -> String {
        guard let position, !position.isEmpty else { return String(localized: "宛先を選ばずに送ったメッセージは、このメンバーへ届きます。") }
        return String(localized: "宛先を選ばずに送ったメッセージは、このメンバー（\(position)）へ届きます。")
    }
    /// The list row's one line. A machine seat's stream row is never shown there (Owner 2026-12-04).
    var listSubtitle: String {
        if let text = summary?.text, !text.isEmpty { return text }
        if let recent, recent.kind != "machine_event" { return recent.preview }
        return purpose.isEmpty ? String(localized: "チームで話す") : purpose
    }
}

struct Owner: Decodable, Equatable {
    let name: String
    let profile: String
    var avatar: String
    var avatarVersion: String? = nil
    let xUrl: String
    let githubUrl: String
    let links: [OwnerLink]
    /// The language AIs write to the user in (owner-language.md): nil = a server without the setting, "" = not set.
    var language: String? = nil
}

struct OwnerLink: Decodable, Identifiable, Equatable {
    let label: String
    let url: String
    var id: String { label + url }
}

struct Member: Decodable, Identifiable, Equatable {
    let id: String
    let name: String?
    let displayName: String?
    let position: String?

    var title: String { displayName ?? name ?? id }
}

struct Delivery: Decodable, Equatable {
    let target: String
    let delivery: String
    /// Optional per-participant evidence of an accepted-but-untracked delivery (conversation delivery.md "受付済みの追跡中断").
    var deliveryTracking: DeliveryTracking? = nil
    /// rooms.md 一回の送信は一行: set on a folded room row. `toSeat` marks a clone recipient.
    var name: String? = nil
    var toSeat: MessageSeat? = nil
}

/// What a folded room send (two or more recipients) says: who it went to, and who was not reached.
struct RoomSend: Equatable {
    struct Line: Equatable { let text: String; let danger: Bool }
    let recipients: String
    let lines: [Line]
}

/// Optional `deliveryTracking` of a failed delivery. Decoding never throws: a wrong type or a missing field leaves the
/// fields nil, so a malformed value can never break the timeline and never counts as `isAcceptedCompletionUnknown`.
struct DeliveryTracking: Decodable, Equatable {
    let schema: String?
    let admission: String?
    let completion: String?

    private enum CodingKeys: String, CodingKey { case schema, admission, completion }

    init(from decoder: Decoder) {
        let container = try? decoder.container(keyedBy: CodingKeys.self)
        schema = (try? container?.decodeIfPresent(String.self, forKey: .schema)) ?? nil
        admission = (try? container?.decodeIfPresent(String.self, forKey: .admission)) ?? nil
        completion = (try? container?.decodeIfPresent(String.self, forKey: .completion)) ?? nil
    }

    /// Only the exact known tuple counts; anything else keeps the ordinary failure display.
    var isAcceptedCompletionUnknown: Bool {
        schema == "bellteam.delivery-tracking.v1" && admission == "accepted" && completion == "unknown"
    }
}

struct RecentMessage: Decodable, Equatable {
    let id: String
    let kind: String?
    let direction: String?
    let sender: Member?
    let message: String?
    let at: String

    var preview: String {
        let text = message?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if text.isEmpty { return String(localized: "画像") }
        let plain = Self.plain(String(text.prefix(1000))) // the row shows one line
        return plain.isEmpty ? text.replacingOccurrences(of: "\n", with: " ") : plain
    }

    /// The words of a Markdown message without its marks, on one line.
    static func plain(_ markdown: String) -> String {
        // A backslash inside a path (C:\Users\kite\.config) is not a Markdown escape.
        let kept = markdown.replacingOccurrences(of: #"(?<=[A-Za-z0-9_.:~])\\"#, with: "\u{E000}", options: .regularExpression)
        guard let parsed = try? AttributedString(markdown: kept, options: .init(interpretedSyntax: .full,
                                                  failurePolicy: .returnPartiallyParsedIfPossible)) else { return "" }
        var result = "", block: Int?
        for run in parsed.runs {
            let intent = run.presentationIntent?.components
            if intent?.contains(where: { $0.kind == .thematicBreak }) == true { continue }
            var words = String(parsed[run.range].characters)
            if intent?.first?.identity != block {
                block = intent?.first?.identity
                result += "\n"
                if intent?.contains(where: { if case .listItem = $0.kind { true } else { false } }) == true {
                    words = words.replacingOccurrences(of: #"^\[[ xX]\] "#, with: "", options: .regularExpression)
                }
            }
            result += words
        }
        return result.replacingOccurrences(of: "\u{E000}", with: "\\").replacingOccurrences(of: "\u{FFFC}", with: "")
            .split(whereSeparator: \.isNewline).map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }.joined(separator: " ")
    }
}

struct TimelineMessage: Decodable, Identifiable, Equatable {
    let id: String
    let kind: String?
    let direction: String?
    var sender: Member?
    let targets: [Member]?
    let at: String
    var message: String?
    /// Failure rows only (opencode-seat.md "Failures"): a known code reads in the app's language.
    var code: String? = nil
    let image: Bool?
    let imageCount: Int?
    let imageUrl: String?
    let imageUrls: [String]?
    let delivery: String?
    let deliveries: [Delivery]?
    let routing: RoomRouting?
    var peerName: String?
    /// Peer rows only: the other member's id.
    var peer: String? = nil
    let peerPosition: String?
    let secretRequest: SecretRequest?
    let ownerQuestion: OwnerQuestion?
    /// conversation fork-inquiry.md "Records and display". Absent on the main seat and on old bodies.
    var seat: MessageSeat? = nil
    /// clone-chat.md: set on a clone's row (`fromSeat`) and on an Owner row addressed to a clone (`toSeat`).
    var fromSeat: MessageSeat? = nil
    var toSeat: MessageSeat? = nil
    /// Direct rows only. A room row never reads a top-level value; its evidence is `deliveries[i].deliveryTracking`.
    var deliveryTracking: DeliveryTracking? = nil
    /// conversation reply.md. Absent when the row is not a reply and on old bodies.
    var replyTo: ReplyReference? = nil
    /// conversation forward.md. Present only on a forwarded or shared row.
    var origin: MessageOrigin? = nil
    /// conversation machine-stream.md. Present only on a machine seat's stream row (`kind: "machine_event"`).
    var machineEvent: MachineEvent? = nil
    /// Room rows only: whose log the row came from. A direct row has none (it is the open chat's Bot).
    var bot: Member? = nil
    /// Who a bubble is from: the sender, else (a Bot row without one) the log's Bot.
    var author: Member? { isOutgoing ? sender : sender ?? bot }
    /// Peer rows only: what was asked, under the label. Absent on older rows and servers.
    var requestSummary: String? = nil

    /// The Bot-to-Bot row's label: "sender → recipient" (Owner 2026-12-04).
    func peerLabel(logName: String?) -> String {
        let member = String(localized: "メンバー")
        let own = bot?.name ?? logName ?? member, other = peerName ?? member
        return direction == "sent" ? "\(own) → \(other)" : "\(other) → \(own)"
    }
    /// conversation forward.md "Files". Present only on a row that carries files.
    var files: [MessageFile]? = nil

    var isOutgoing: Bool { direction == "outgoing" || sender?.id == "user" }
    var isFork: Bool { seat?.kind == "fork" }
    /// A bubble spoken by the log's own clone. A peer row from another Bot's clone does not count.
    var isCloneSpeech: Bool { !isOutgoing && !isPeer && fromSeat?.kind == "clone" }
    /// "→ 分身N" on a row addressed to a clone.
    var cloneRecipient: String? {
        guard isOutgoing, toSeat?.kind == "clone" else { return nil }
        return CloneRef(cloneId: toSeat?.cloneId ?? "", number: toSeat?.number).label
    }
    /// The row belongs to a clone on this log's own side, so the Bot's rows need speaker headers.
    var hasOwnClone: Bool { isCloneSpeech || cloneRecipient != nil }
    /// conversation clone-chat.md "Speaker name": the server's names for a clone are Japanese, so the app names it from the
    /// member's name in its own list and its own label. A member the list does not have keeps the server's name.
    /// The server's two fixed names (自動実行, ユーザー) are named here too; `memberName("user")` is the Owner's profile name.
    func namingClones(_ memberName: (String) -> String?) -> TimelineMessage {
        func built(_ id: String?, _ seat: MessageSeat?) -> String? {
            guard let id, let member = memberName(id) else { return nil }
            let label = CloneRef(cloneId: "", number: seat?.number).label
            return String(localized: "\(member)（\(label)）")
        }
        func fixed(_ id: String?) -> String? {
            switch id {
            case "scheduler": String(localized: "自動実行")
            case "user": memberName("user").flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "あなた")
            default: nil
            }
        }
        var row = self
        if let text = OpenCodeFailure.text(code) { row.message = text }
        if let sender, let name = fixed(sender.id) { row.sender = Member(id: sender.id, name: name, displayName: nil, position: sender.position) }
        if isPeer, let name = fixed(peer) { row.peerName = name }
        if let name = fixed(replyTo?.senderID) { row.replyTo?.senderName = name }
        if let name = fixed(origin?.fromID) { row.origin?.fromName = name }
        if isCloneSpeech, let sender, let name = built(sender.id, fromSeat) {
            row.sender = Member(id: sender.id, name: name, displayName: nil, position: sender.position)
        }
        if isPeer, direction == "received", fromSeat?.kind == "clone", let name = built(peer, fromSeat) { row.peerName = name }
        if let clone = replyTo?.senderClone, let name = built(replyTo?.senderID, clone) { row.replyTo?.senderName = name }
        if let clone = origin?.fromClone, let name = built(origin?.fromID, clone) { row.origin?.fromName = name }
        return row
    }
    /// conversation forward.md "What can be forwarded": message / interim / peer rows and room messages. Not cards, not a row the server has not saved.
    var isForwardable: Bool {
        guard secretRequest == nil, ownerQuestion == nil, !id.hasPrefix("local-pending-") else { return false }
        return kind == nil || ["message", "interim", "peer", "schedule"].contains(kind!) || isStreamBubble
    }
    /// machine-stream.md「Reply, forward, quote and copy of a bubble」: a machine seat's answer bubble is a message bubble. Plain words, thinking, tools and cards are not.
    var isStreamBubble: Bool { kind == "machine_event" && machineEvent?.isBubble == true }
    /// conversation reply.md "What can be quoted": message / interim rows and room posts that the server already holds.
    var isQuotable: Bool {
        guard !isPeer, secretRequest == nil, ownerQuestion == nil, !id.hasPrefix("local-pending-") else { return false }
        return kind == nil || ["message", "interim", "schedule"].contains(kind!) || isStreamBubble
    }
    var isPeer: Bool { kind == "peer" }
    var displayedImageURLs: [String] { imageUrls ?? imageUrl.map { [$0] } ?? [] }
    var status: String? {
        if routing?.status == "failed" { return "failed" }
        if let delivery { return delivery }
        let values = deliveries?.map(\.delivery) ?? []
        if values.contains("failed") { return "failed" }
        if values.contains("running") { return "running" }
        if values.contains("queued") { return "queued" }
        if values.contains("stopped") { return "stopped" }
        return values.isEmpty ? nil : "delivered"
    }
    /// conversation rooms.md 一回の送信は一行 / 画面の契約. Nil: draw the row as before.
    var roomSend: RoomSend? {
        guard isOutgoing, let deliveries, deliveries.count > 1 else { return nil }
        var names: [String] = [], failed: [String] = [], unknown: [String] = [], uncompleted: [String] = [], stopped: [String] = []
        for entry in deliveries {
            guard var name = entry.name, !name.isEmpty else { return nil }
            if entry.toSeat?.kind == "clone" {
                let label = CloneRef(cloneId: "", number: entry.toSeat?.number).label
                name = String(localized: "\(name)（\(label)）")
            }
            names.append(name)
            switch entry.delivery {
            case "failed" where entry.deliveryTracking?.isAcceptedCompletionUnknown == true: uncompleted.append(name)
            case "failed": failed.append(name)
            case "unknown": unknown.append(name)
            case "stopped": stopped.append(name)
            default: break
            }
        }
        let separator = String(localized: "roomSend.separator")
        func joined(_ names: [String]) -> String { names.joined(separator: separator) }
        let listed = names.count > 3 ? String(localized: "\(joined(Array(names.prefix(2))))ほか\(names.count - 2)人") : joined(names)
        var lines: [RoomSend.Line] = []
        if !failed.isEmpty { lines.append(.init(text: String(localized: "届かなかった相手：\(joined(failed))"), danger: true)) }
        if !unknown.isEmpty { lines.append(.init(text: String(localized: "届いたか確認できない相手：\(joined(unknown))"), danger: false)) }
        if !uncompleted.isEmpty { lines.append(.init(text: String(localized: "完了を確認できない相手：\(joined(uncompleted))"), danger: false)) }
        if !stopped.isEmpty { lines.append(.init(text: String(localized: "中断した相手：\(joined(stopped))"), danger: false)) }
        return RoomSend(recipients: String(localized: "\(listed)宛て"), lines: lines)
    }
    /// web conversation.md "受付後の追跡故障を未達へ読み替えない": a failed delivery the seat accepted whose completion is unknown.
    /// Direct row: its own tuple. Room row: routing not failed and every failed participant carries the tuple.
    var completionUnknown: Bool {
        if routing?.status == "failed" { return false }
        if let delivery { return delivery == "failed" && deliveryTracking?.isAcceptedCompletionUnknown == true }
        let failures = deliveries?.filter { $0.delivery == "failed" } ?? []
        return !failures.isEmpty && failures.allSatisfy { $0.deliveryTracking?.isAcceptedCompletionUnknown == true }
    }
}

/// The codes of contract opencode-seat.md "Failures". Unknown or missing: nil, and the row keeps the server's text.
enum OpenCodeFailure {
    static func text(_ code: String?) -> String? {
        let signIn = SettingsPage.ai.title
        // Rows saved before keep the old names (TRIAL_ENDED, CREDIT_USED, KEY_PROBLEM, CREDIT_OFF).
        return switch code {
        case "OPENCODE_PLAN_NOT_ELIGIBLE", "OPENCODE_TRIAL_ENDED": String(localized: "このGoogleアカウントでは、Ultraお試しのモデルを使えません。Google AI Ultraに入っていないか、お試しの期間が終わっています。APIキーのモデルか、別のAIに切り替えてください。")
        case "OPENCODE_ALLOWANCE_USED": String(localized: "Ultraお試しの今月分を使い切りました。APIキーのモデルか、別のAIに切り替えてください。")
        case "OPENCODE_SIGN_IN_EXPIRED": String(localized: "Googleのログインが切れました。Googleの決まりで、7日ごとにログインが必要です。「\(signIn)」からログインし直してください。")
        case "OPENCODE_NOT_SIGNED_IN": String(localized: "OpenCodeにまだログインしていません。「\(signIn)」からログインしてください。")
        case "OPENCODE_API_LIMIT_USED", "OPENCODE_CREDIT_USED": String(localized: "Gemini APIの残高か上限を使い切りました。Google AI Studioで確かめるか、別のモデルに切り替えてください。")
        case "OPENCODE_API_KEY_PROBLEM", "OPENCODE_KEY_PROBLEM": String(localized: "Gemini APIキーを使えませんでした。設定の「OpenCodeでGemini APIキーを使う」で、キーを確かめてください。")
        case "OPENCODE_RATE_LIMITED": String(localized: "Googleが混み合っていて、今は答えられませんでした。少し待って、もう一度送ってください。")
        case "OPENCODE_API_KEY_OFF", "OPENCODE_CREDIT_OFF": String(localized: "「OpenCodeでGemini APIキーを使う」がオフなので、送っていません。オンにするか、別のモデルに切り替えてください。")
        default: nil
        }
    }
}

/// 転送・共有された行の印（conversation forward.md）。`message`はコメント＋内容で、`contentStart`（Unicodeスカラー数）で分ける。
struct MessageOrigin: Decodable, Equatable {
    let kind: String
    var fromName: String?
    var fromID: String? = nil
    /// `from.clone: {number?}`: the original author was a clone.
    var fromClone: MessageSeat? = nil
    let at: String?
    let contentStart: Int
    let app: String?
    let urls: [String]

    private enum CodingKeys: String, CodingKey { case kind, from, at, contentStart, app, urls }
    private struct From: Decodable { let id: String?; let name: String?; let clone: MessageSeat? }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        kind = (try? c.decode(String.self, forKey: .kind)) ?? ""
        let from = try? c.decode(From.self, forKey: .from)
        fromName = from?.name
        fromID = from?.id
        fromClone = from?.clone
        at = try? c.decode(String.self, forKey: .at)
        contentStart = max(0, (try? c.decode(Int.self, forKey: .contentStart)) ?? 0)
        app = try? c.decode(String.self, forKey: .app)
        urls = (try? c.decode([String].self, forKey: .urls)) ?? []
    }

    var isForward: Bool { kind == "forward" }
    var isShare: Bool { kind == "share" }

    /// コメント（オーナー自身の言葉）と内容に分ける。
    func split(_ text: String) -> (comment: String, content: String) {
        let scalars = Array(text.unicodeScalars)
        let at = min(contentStart, scalars.count)
        func string(_ slice: ArraySlice<Unicode.Scalar>) -> String {
            String(String.UnicodeScalarView(slice)).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        return (string(scalars[..<at]), string(scalars[at...]))
    }
}

/// The quote a reply carries (conversation reply.md "Saved record"). The client draws the quote only from this snapshot.
struct ReplyReference: Decodable, Equatable {
    static let textLimit = 300

    let id: String
    let available: Bool
    let senderID: String?
    var senderName: String?
    /// `sender.clone: {number?}`: the quoted row was a clone's.
    var senderClone: MessageSeat? = nil
    let text: String
    let truncated: Bool
    let image: Bool
    /// true when the Owner quoted a selected part; `text` is then that part (reply.md "Quoting a selected part").
    let part: Bool
    /// Code-point range of the part in the original's saved text, when the server located it. Only a hint for the highlight.
    let rangeStart: Int?
    /// The full selection a new reply will send. nil for a reference decoded from history.
    let selection: String?

    private enum CodingKeys: String, CodingKey { case id, available, sender, text, truncated, image, part, range }
    private struct Sender: Decodable { let id: String?; let name: String?; let clone: MessageSeat? }
    private struct Range: Decodable { let start: Int? }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        available = (try? c.decode(Bool.self, forKey: .available)) ?? false
        let sender = try? c.decode(Sender.self, forKey: .sender)
        senderID = sender?.id
        senderName = sender?.name
        senderClone = sender?.clone
        text = (try? c.decode(String.self, forKey: .text)) ?? ""
        truncated = (try? c.decode(Bool.self, forKey: .truncated)) ?? false
        image = (try? c.decode(Bool.self, forKey: .image)) ?? false
        part = (try? c.decode(Bool.self, forKey: .part)) ?? false
        rangeStart = (try? c.decode(Range.self, forKey: .range))?.start
        selection = nil
    }

    /// The same snapshot the server will save, for the composer bar and the pending row until the history item arrives.
    init(quoting message: TimelineMessage, senderName: String, selection: String? = nil) {
        let source = (selection ?? message.message ?? "").replacingOccurrences(of: "\r\n", with: "\n")
        let scalars = source.unicodeScalars
        id = message.id
        available = true
        senderID = message.sender?.id
        self.senderName = senderName
        truncated = scalars.count > Self.textLimit
        // The server strips the marks when it serves a quote; this local one is drawn until that row arrives.
        text = Self.unmarked(truncated ? String(String.UnicodeScalarView(scalars.prefix(Self.textLimit))) : source)
        image = selection == nil && (message.image == true || message.displayedImageURLs.count > 0)
        part = selection != nil
        rangeStart = nil
        self.selection = selection
    }

    /// The list preview's rule, line by line so the quote keeps its line breaks (the server's rule is line based too).
    private static func unmarked(_ text: String) -> String {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false).compactMap { line -> String? in
            if line.allSatisfy(\.isWhitespace) { return "" }
            let plain = RecentMessage.plain(String(line))
            return plain.isEmpty ? nil : plain
        }
        let result = lines.joined(separator: "\n")
        return result.isEmpty ? text : result
    }

    /// The composer bar's one line.
    var barText: String {
        quotedText.split(whereSeparator: \.isNewline).joined(separator: " ")
    }

    /// Quote line shown in a bubble and in the composer.
    var quotedText: String {
        if text.isEmpty { return image ? String(localized: "（画像）") : "" }
        return truncated ? text + "…" : text
    }
}

/// Optional `seat` of a direct-conversation row. Only `kind` is read; a wrong type or an unknown kind leaves
/// `kind` nil (or unknown) so the row stays a main-seat row and never breaks the timeline.
struct MessageSeat: Decodable, Equatable {
    let kind: String?
    var cloneId: String? = nil
    var number: Int? = nil

    private enum CodingKeys: String, CodingKey { case kind, cloneId, number }

    init(from decoder: Decoder) {
        let container = try? decoder.container(keyedBy: CodingKeys.self)
        kind = try? container?.decodeIfPresent(String.self, forKey: .kind)
        cloneId = try? container?.decodeIfPresent(String.self, forKey: .cloneId)
        number = try? container?.decodeIfPresent(Int.self, forKey: .number)
    }
}

struct RoomRouting: Decodable, Equatable {
    let status: String
    let responders: [String]
}

struct QueueItem: Decodable, Identifiable, Equatable {
    let id: String
    let botId: String?
    let botName: String?
    let status: String
    let groupId: String?
    let message: String?
    /// 実行中のターンへ差し込まれた配送。無い旧サーバーではfalse扱い。
    var steered: Bool?
    /// 実行中の行だけ本体が付ける作業中の言葉（Claude Codeの言葉、…なし）。選びも並べ替えもしない。無い旧サーバーでは無し。
    var workingWord: String?

    /// 作業中の表示。言葉があれば「Mulling…」、無ければ従来の「処理中」。
    var workingLabel: String { workingWord.map { "\($0)…" } ?? String(localized: "処理中") }

    /// Botの実行中ターンごとに「処理中」を1行だけ出す。差し込まれた配送はそのターンの行にまとめる。
    static func displayItems(_ items: [QueueItem]) -> [QueueItem] {
        enum Key: Hashable { case bot(String, String), unknown(String) }
        var seen: Set<Key> = []
        return items.filter { item in
            let status = item.steered == true ? "running" : item.status
            // botIdを持たない古い項目同士は、別の配送として残す。
            let key = item.botId.map { Key.bot($0, status) } ?? .unknown(item.id)
            return seen.insert(key).inserted
        }
    }
}

struct Schedule: Decodable, Identifiable, Equatable {
    let id: String
    let name: String?
    let kind: String
    let prompt: String?
    let command: String?
    let at: String?
    let expression: String?
    let timezone: String?
    let nextRunAt: String?
    let enabled: Bool?
    let targets: [String]?
    let intervalDays: Int?
    let startDate: String?
    let time: String?
    let intervalHours: Int?
    let startHour: Int?
    let endHour: Int?
    let minute: Int?

    var title: String { name?.isEmpty == false ? name! : (prompt ?? command ?? String(localized: "予定")) }
}

enum ChatTarget: Hashable, Sendable {
    case bot(String)
    case room(String)

    var id: String {
        switch self { case .bot(let id), .room(let id): id }
    }
    var isRoom: Bool {
        if case .room = self { return true }
        return false
    }
    var path: String { "/api/\(isRoom ? "rooms" : "bots")/\(id)" }
}

/// 会話を開き直す時にすぐ出す前回の先頭の頁。端末には保存しない。
struct ConversationPage {
    let items: [TimelineMessage]
    let hasMore: Bool
    let remainingBefore: Int
}

struct ListResponse<T: Decodable>: Decodable {
    let items: [T]
    let hasMore: Bool
    /// 返した先頭より古い件数。この項目が無い旧本体の間は、読み足すまで全長が分からない。
    var remainingBefore: Int?
}

/// machine-stream.md "One read by id": the answer to `messages?ids=`. A server from before that read ignores `ids` and answers its newest page, which has no `by_ids`.
struct RowsByIDResponse: Decodable {
    let items: [TimelineMessage]
    var byIds: Bool?
}

struct BotsResponse: Decodable { var bots: [Bot] }
struct RoomsResponse: Decodable { var rooms: [Room] }
struct RoomResponse: Decodable { let room: Room }
struct OwnerResponse: Decodable { var owner: Owner }
struct QueueResponse: Decodable { let items: [QueueItem] }

enum BotStopOutcome: Equatable { case sent, confirmed }

struct BotStopResponse: Decodable {
    let botId: String
    let status: String
    let sessionPreserved: Bool?

    func outcome(httpStatus: Int, expectedBotId: String) -> BotStopOutcome? {
        guard botId == expectedBotId else { return nil }
        return switch (httpStatus, status) {
        case (202, "stop_sent"): .sent
        case (200, "interrupted") where sessionPreserved == true: .confirmed
        default: nil
        }
    }
}

struct AIControlResponse: Decodable { let control: AIControl }
struct AIControlUpdate: Encodable { let paused: Bool }

struct AIControl: Decodable, Equatable {
    enum State: String, Decodable { case enabled, stopping, stopped, unconfirmed }

    let paused: Bool
    let state: State
    let updatedAt: String?
    let unconfirmedBotIds: [String]
    let commandsConfirmed: Bool?
    let error: String?
}
struct SchedulesResponse: Decodable { let schedules: [Schedule] }
struct AllSchedulesResponse: Decodable {
    struct Source: Decodable {
        let kind: String
        let id: String
        let schedules: [Schedule]
        var target: ChatTarget? {
            switch kind {
            case "bot": .bot(id)
            case "room": .room(id)
            default: nil
            }
        }
    }
    let sources: [Source]

    /// 表示中の全員が1回ずつ揃っている時だけ返す。欠けた応答で前回の予定を成功に見せない。
    func schedules(expected: Set<ChatTarget>) throws -> [ChatTarget: [Schedule]] {
        var pages: [ChatTarget: [Schedule]] = [:]
        for source in sources {
            guard let target = source.target, pages.updateValue(source.schedules, forKey: target) == nil else {
                throw BellAPIError.invalidResponse
            }
        }
        let missing = expected.subtracting(pages.keys)
        guard missing.isEmpty else {
            let rooms = missing.filter(\.isRoom).count
            throw ScheduleListIncomplete(expected: expected.count, received: pages.count,
                                         missingBots: missing.count - rooms, missingRooms: rooms)
        }
        return pages
    }
}
/// 応答に取得対象が欠けた時の失敗。診断へIDを渡さないよう件数だけを持つ。
struct ScheduleListIncomplete: LocalizedError {
    let expected: Int
    let received: Int
    let missingBots: Int
    let missingRooms: Int
    var errorDescription: String? { BellAPIError.invalidResponse.errorDescription }
    var diagnosticContext: String {
        "schedule_expected=\(expected)\nschedule_received=\(received)"
            + "\nschedule_missing_bots=\(missingBots)\nschedule_missing_rooms=\(missingRooms)"
    }
}
struct ScheduleSource: Equatable, Sendable {
    let target: ChatTarget
    let name: String

    /// 削除待ちのBotは一覧に残るが、本体の全件取得には含まれない。
    static func listed(bots: [Bot]) -> [Self] {
        bots.filter { $0.deleting != true }.map { Self(target: .bot($0.id), name: $0.displayName) }
    }
}
struct ScheduleResponse: Decodable { let schedule: Schedule }
struct SessionResponse: Decodable {
    /// 本体のログイン契約（app-sessions.md 7a）。古い本体には無く、その時は従来のAccess経路を使う。
    struct Login: Decodable, Equatable { let capability: Bool; let bound: Bool; let enforced: Bool }
    let authenticated: Bool
    let authMode: String
    var login: Login? = nil
    var sessionId: String? = nil
}
struct HarnessOption: Decodable, Identifiable {
    let id: String
    let name: String
    /// a451: the AI's install state; nil from a server that does not return it.
    var install: CLIInstall? = nil

    private enum CodingKeys: String, CodingKey { case id, name, install }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        install = try? c.decodeIfPresent(CLIInstall.self, forKey: .install)
    }
}
enum OfficialAuthenticationStatus: String, Decodable {
    case waiting, authenticated, blocked, failed
}
struct SetupAuthentication: Decodable, Equatable {
    let status: OfficialAuthenticationStatus
    let url: String?
    let userCode: String?
    let inputRequired: Bool
    let message: String?
    let authUi: AuthenticationUI?
    /// 進行中の公式認証。旧本体には無い（nil）。
    var sessionId: String? = nil
    /// Aitermの生の認証画面（live-PTY）。nilは旧本体で、`authUi`の従来の画面を使う。
    var terminal: AuthenticationTerminal? = nil
}

/// The official login's live screen (auth-unification D3). `alive` false: the CLI exited; `screen` keeps its last (redacted) text.
struct AuthenticationTerminal: Decodable, Equatable {
    let screen: String
    let alive: Bool
    var seq: Int? = nil
}

/// `POST .../input` of the live screen: exactly one of `text` (with `submit`) or `key`.
struct AuthenticationTerminalInput: Encodable {
    static let keys = ["Enter", "Up", "Down", "Left", "Right", "Escape", "Tab", "Backspace", "Ctrl+C", "Space"]
    let sessionId: String
    var text: String? = nil
    var submit: Bool? = nil
    var key: String? = nil
    private enum CodingKeys: String, CodingKey { case sessionId = "session_id", text, submit, key }
}

struct AuthenticationBinding: Codable, Equatable {
    let sessionId: String
    let launchId: String?
    let metadataIdentity: String
    let nativeId: String
    let paneId: String
    let serverPid: Int
    let serverStarted: String
    let panePid: Int
    let paneStarted: String

    private enum DecodeKeys: String, CodingKey {
        case sessionId, launchId, metadataIdentity, nativeId, paneId
        case serverPid, serverStarted, panePid, paneStarted
    }
    private enum EncodeKeys: String, CodingKey {
        case sessionId = "session_id", launchId = "launch_id", metadataIdentity = "metadata_identity"
        case nativeId = "native_id", paneId = "pane_id", serverPid = "server_pid"
        case serverStarted = "server_started", panePid = "pane_pid", paneStarted = "pane_started"
    }

    init(from decoder: Decoder) throws {
        let value = try decoder.container(keyedBy: DecodeKeys.self)
        sessionId = try value.decode(String.self, forKey: .sessionId)
        launchId = try value.decodeIfPresent(String.self, forKey: .launchId)
        metadataIdentity = try value.decode(String.self, forKey: .metadataIdentity)
        nativeId = try value.decode(String.self, forKey: .nativeId)
        paneId = try value.decode(String.self, forKey: .paneId)
        serverPid = try value.decode(Int.self, forKey: .serverPid)
        serverStarted = try value.decode(String.self, forKey: .serverStarted)
        panePid = try value.decode(Int.self, forKey: .panePid)
        paneStarted = try value.decode(String.self, forKey: .paneStarted)
    }

    func encode(to encoder: Encoder) throws {
        var value = encoder.container(keyedBy: EncodeKeys.self)
        try value.encode(sessionId, forKey: .sessionId)
        try value.encode(launchId, forKey: .launchId)
        try value.encode(metadataIdentity, forKey: .metadataIdentity)
        try value.encode(nativeId, forKey: .nativeId)
        try value.encode(paneId, forKey: .paneId)
        try value.encode(serverPid, forKey: .serverPid)
        try value.encode(serverStarted, forKey: .serverStarted)
        try value.encode(panePid, forKey: .panePid)
        try value.encode(paneStarted, forKey: .paneStarted)
    }
}

struct AuthenticationUI: Decodable, Equatable {
    enum Schema: String, Decodable { case v1 = "aiterm.auth-ui.v1" }
    enum Stage: String, Decodable {
        case openUrl = "open_url", deviceCode = "device_code", pasteCode = "paste_code"
        case select, waiting, complete, failed, unavailable
    }
    enum Input: String, Decodable { case authorizationCode = "authorization_code", choice }
    struct Choice: Decodable, Equatable, Identifiable { let id: String; let label: String }

    let schema: Schema
    let stage: Stage
    let title: String
    let message: String
    let binding: AuthenticationBinding?
    let url: String?
    let userCode: String?
    let input: Input?
    let choices: [Choice]
    let promptDigest: String?

    var officialURL: URL? { Self.officialURL(url) }
    static func officialURL(_ url: String?) -> URL? {
        guard let url, let value = URL(string: url), value.scheme == "https", value.host != nil,
              value.user == nil, value.password == nil else { return nil }
        return value
    }
    var canRespond: Bool {
        guard binding != nil, promptDigest?.isEmpty == false else { return false }
        return switch (stage, input) {
        case (.pasteCode, .authorizationCode): officialURL != nil
        case (.select, .choice): !choices.isEmpty
        default: false
        }
    }

    func reply(_ response: AuthenticationReply.Response) -> AuthenticationReply? {
        guard canRespond, let binding, let promptDigest else { return nil }
        switch (input, response) {
        case (.authorizationCode, .authorizationCode(let value)) where !value.isEmpty:
            return AuthenticationReply(binding: binding, promptDigest: promptDigest, response: response)
        case (.choice, .choice(let id)) where choices.contains(where: { $0.id == id }):
            return AuthenticationReply(binding: binding, promptDigest: promptDigest, response: response)
        default: return nil
        }
    }
}

struct AuthenticationReply: Encodable {
    enum Response: Encodable {
        case authorizationCode(String), choice(String)

        private enum CodingKeys: String, CodingKey { case kind, value, id }
        func encode(to encoder: Encoder) throws {
            var container = encoder.container(keyedBy: CodingKeys.self)
            switch self {
            case .authorizationCode(let value):
                try container.encode("authorization_code", forKey: .kind)
                try container.encode(value, forKey: .value)
            case .choice(let id):
                try container.encode("choice", forKey: .kind)
                try container.encode(id, forKey: .id)
            }
        }
    }

    let binding: AuthenticationBinding
    let promptDigest: String
    let response: Response

    private enum CodingKeys: String, CodingKey { case binding, promptDigest = "prompt_digest", response }
}
struct SetupResponse: Decodable {
    let phase: String
    let harness: String?
    let harnesses: [HarnessOption]
    let guideBotId: String?
    let complete: Bool
    let auth: SetupAuthentication?
    /// a365: the stored AI choice is retired. nil = no notice.
    var harnessNotice: String? = nil
    /// a451: the chosen AI's install state; nil from a server that does not return it.
    var install: CLIInstall? = nil
    /// opencode: the data terms of the trial; nil for the other AIs.
    var startTerms: String? = nil
}
struct HarnessSelection: Encodable { let harness: String }
struct SetupEmptyBody: Encodable {}
/// The gemini-web row carries its login inline (usage/harness-accounts.md gw06b/c/e): no CLI, no per-id route.
struct HarnessLogin: Decodable, Equatable {
    enum State: String, UnknownDecodable { case ready, loginRequired = "login_required", unknown; static let unknownCase = State.unknown }
    @ServerValue var state: State
    let notice: String?
}
struct HarnessAuthenticationOption: Decodable, Identifiable {
    let id: String
    let name: String
    let members: Int
    let startWarning: String?
    let reloginSupported: Bool?
    /// Whether the saved login can be removed here. nil from an older server (the legacy rules apply).
    let removable: Bool?
    /// a451: nil from a server that does not return it.
    let install: CLIInstall?
    /// Only the gemini-web row. When present the state comes from here and nothing else is read for the row.
    let login: HarnessLogin?
    /// Terms the server wants shown before every start (OpenCode's Google data terms).
    let startTerms: String?

    init(id: String, name: String, members: Int, startWarning: String?, reloginSupported: Bool? = nil, install: CLIInstall? = nil, login: HarnessLogin? = nil, removable: Bool? = nil, startTerms: String? = nil) {
        self.startTerms = startTerms
        self.removable = removable
        self.id = id
        self.name = name
        self.members = members
        self.startWarning = startWarning
        self.reloginSupported = reloginSupported
        self.install = install
        self.login = login
    }

    private enum CodingKeys: String, CodingKey { case id, name, members, startWarning, reloginSupported, removable, install, login, startTerms }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        name = try c.decode(String.self, forKey: .name)
        members = try c.decode(Int.self, forKey: .members)
        startWarning = try c.decodeIfPresent(String.self, forKey: .startWarning)
        reloginSupported = try c.decodeIfPresent(Bool.self, forKey: .reloginSupported)
        removable = try c.decodeIfPresent(Bool.self, forKey: .removable)
        // A body this app cannot read reads as absent (an older server), never as a failed list.
        install = try? c.decodeIfPresent(CLIInstall.self, forKey: .install)
        login = try? c.decodeIfPresent(HarnessLogin.self, forKey: .login)
        startTerms = try c.decodeIfPresent(String.self, forKey: .startTerms)
    }

    var usageText: String { members > 0 ? String(localized: "\(members)人が使用") : String(localized: "使用していません") }
    /// reloginSupported=falseは認証済みからの入り直しだけを断る。未認証なら初回の認証は始められる。
    func canStart(_ auth: SetupAuthentication?) -> Bool {
        guard reloginSupported == false else { return true }
        return auth != nil && auth?.status != .authenticated
    }
    func needsStartConfirmation(_ auth: SetupAuthentication?) -> Bool { needsStartConfirmation(auth, warning: startWarning) }
    func needsStartConfirmation(_ auth: SetupAuthentication?, warning: String?) -> Bool {
        reloginSupported != false && warning?.isEmpty == false && auth?.status != .blocked
    }
}
struct HarnessAuthenticationsResponse: Decodable { let harnesses: [HarnessAuthenticationOption] }
struct HarnessAuthenticationResponse: Decodable {
    let harness: String
    let auth: SetupAuthentication?
    /// Absent from an older server: the list row's value and the legacy rules apply.
    let removable: Bool?
    /// `hasStartWarning` false: an older server (use the row's). True with nil: the server says there is nothing to warn about.
    let startWarning: String?
    let hasStartWarning: Bool
    let startTerms: String?

    private enum CodingKeys: String, CodingKey { case harness, auth, removable, startWarning, startTerms }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        harness = try c.decode(String.self, forKey: .harness)
        auth = try c.decodeIfPresent(SetupAuthentication.self, forKey: .auth)
        removable = try c.decodeIfPresent(Bool.self, forKey: .removable)
        hasStartWarning = c.contains(.startWarning)
        startWarning = try c.decodeIfPresent(String.self, forKey: .startWarning)
        startTerms = try c.decodeIfPresent(String.self, forKey: .startTerms)
    }
}
struct FeatureField: Decodable, Identifiable, Equatable {
    let key: String
    let label: String
    let secret: Bool
    let value: String
    let configured: Bool
    var id: String { key }
}
struct FeatureSettingError: Decodable, Equatable { let code: String; let message: String }
struct FeatureSetting: Decodable, Identifiable, Equatable {
    let id: String
    let title: String
    let enabled: Bool
    let status: String
    let fields: [FeatureField]
    let error: FeatureSettingError?
    /// How to get the secret a field wants (onePassword). Absent on an older body: the extras stay hidden.
    let guide: FeatureGuide?
    /// onePassword while connected: readable vault names and the SSH key count. Absent otherwise.
    let connection: OnePasswordConnection?

    private enum CodingKeys: String, CodingKey { case id, title, enabled, status, fields, error, guide, connection }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = try c.decode(String.self, forKey: .title)
        enabled = try c.decode(Bool.self, forKey: .enabled)
        status = try c.decode(String.self, forKey: .status)
        fields = try c.decode([FeatureField].self, forKey: .fields)
        error = try c.decodeIfPresent(FeatureSettingError.self, forKey: .error)
        // The extras never fail the list: a body that does not match simply shows nothing new.
        guide = try? c.decodeIfPresent(FeatureGuide.self, forKey: .guide)
        connection = try? c.decodeIfPresent(OnePasswordConnection.self, forKey: .connection)
    }

    var statusText: String {
        if error != nil { return String(localized: "反映エラー") }
        return switch status { case "enabled": String(localized: "有効"); case "disabled": String(localized: "無効"); default: String(localized: "未設定") }
    }
}
struct FeatureGuide: Decodable, Equatable {
    struct Link: Decodable, Equatable { let label: String; let url: String }
    let steps: [String]
    let link: Link?

    /// Only an https link is opened (same rule as the Web Settings guide).
    var openableLink: (label: String, url: URL)? {
        guard let link, let url = URL(string: link.url), url.scheme == "https", url.host?.isEmpty == false else { return nil }
        return (link.label, url)
    }
}
struct OnePasswordConnection: Decodable, Equatable { let vaults: [String]; let sshKeys: Int }

/// The 1Password連携 header badge: the connection result, not the generic enabled/disabled.
enum OnePasswordState: Equatable {
    case connected, off, failed

    init(_ setting: FeatureSetting) { self = setting.error != nil ? .failed : setting.status == "enabled" ? .connected : .off }

    var badgeText: String { switch self { case .connected: String(localized: "連携中"); case .off: String(localized: "未連携"); case .failed: String(localized: "失敗") } }
    var symbol: String { switch self { case .connected: "checkmark.circle.fill"; case .off: "minus.circle.fill"; case .failed: "exclamationmark.triangle.fill" } }

    /// The line under a connected header (wording shared with the Web Settings). nil when not connected.
    static func connectionLine(_ setting: FeatureSetting) -> String? {
        guard OnePasswordState(setting) == .connected else { return nil }
        guard let connection = setting.connection else { return String(localized: "1Passwordにつながっています。") }
        let vaults = connection.vaults.isEmpty ? String(localized: "なし") : connection.vaults.joined(separator: String(localized: "、"))
        return connection.sshKeys > 0
            ? String(localized: "読める保管庫：\(vaults)　SSH鍵：\(connection.sshKeys)件")
            : String(localized: "読める保管庫：\(vaults)　SSH鍵が見つかりません。読める保管庫にSSH鍵を入れるか、サービスアカウントに鍵のある保管庫を足してください。")
    }

    /// Client check before saving; the server validates the token itself.
    static func tokenProblem(_ token: String) -> String? {
        token.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("ops_") ? nil : String(localized: "サービスアカウントのトークン（ops_で始まる文字）を貼ってください。")
    }
}
/// The result line above the 1Password主ボタン (Web `showOnePasswordResult`). Only a PATCH response speaks a result;
/// a later settings refresh may show or hide a failure but never overwrites the line while a check runs.
enum OnePasswordResult: Equatable {
    case none, checking, connected(String), failed(String), off

    var text: String {
        switch self {
        case .none: ""
        case .checking: String(localized: "1Passwordにつないで確かめています…")
        case .connected(let detail): String(localized: "連携できました。\(detail)")
        case .failed(let message): String(localized: "連携できませんでした。\(message)")
        case .off: String(localized: "連携を解除しました。")
        }
    }
}

/// one-password-check.machine.json with the words the server gave.
@MainActor
final class OnePasswordCheck: ObservableObject {
    private let machine = StateMachineRunner("one-password-check.machine.json")
    private var watch: AnyCancellable?
    private var detail = ""

    init() { watch = machine.objectWillChange.sink { [weak self] in self?.objectWillChange.send() } }

    var saving: Bool { machine.isIn("save.running") }
    var result: OnePasswordResult {
        if machine.isIn("result.checking") { return .checking }
        if machine.isIn("result.connected") { return .connected(detail) }
        if machine.isIn("result.failed") { return .failed(detail) }
        return machine.isIn("result.off") ? .off : .none
    }

    func begin() { machine.take("CHECK") }
    func end() { machine.take("DONE") }
    func noAnswer() { machine.take("NO_ANSWER") }

    /// The PATCH response `{setting}`. Unlike the header line, no connection means no detail here (same as Web).
    func saved(_ setting: FeatureSetting) {
        switch OnePasswordState(setting) {
        case .failed: detail = setting.error?.message ?? ""; machine.take("REFUSED")
        case .connected: detail = setting.connection == nil ? "" : OnePasswordState.connectionLine(setting) ?? ""; machine.take("CONNECTED")
        case .off: machine.take("OFF")
        }
    }

    /// A settings refresh (or opening the screen): a failure is shown, a shown failure that cleared is hidden, the rest stays.
    func refreshed(by setting: FeatureSetting) {
        guard OnePasswordState(setting) == .failed else { machine.take("FAILURE_GONE"); return }
        if machine.take("FAILURE_SHOWN") { detail = setting.error?.message ?? "" }
    }
}
/// `GET /api/secret-requests/:id/onepassword-items`. The reference is only submitted, never shown.
struct OnePasswordKey: Decodable, Identifiable, Equatable {
    let title: String
    let vault: String?
    let reference: String
    var id: String { reference }
}
struct OnePasswordKeysResponse: Decodable { let items: [OnePasswordKey] }
extension OnePasswordKey {
    /// The picker's rows, as the Web card (secret-input.js): a sudo picker keeps only references ending in /password
    /// (an older body lists SSH keys for every purpose); the search matches the name or the vault, ignoring case.
    static func choices(_ keys: [OnePasswordKey], sudo: Bool, search: String) -> [OnePasswordKey] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return keys.filter { key in
            (!sudo || key.reference.hasSuffix("/password"))
                && (query.isEmpty || "\(key.title)\n\(key.vault ?? "")".localizedCaseInsensitiveContains(query))
        }
    }

    /// The first line above the rows. `noun` is 鍵 or パスワード.
    static func countLine(shown: Int, search: String, noun: String) -> String {
        shown > 0 ? String(localized: "\(shown)件から選んでください")
            : String(localized: "「\(search.trimmingCharacters(in: .whitespacesAndNewlines))」に合う\(noun)がありません")
    }
}
/// What the SSH key picker shows. An absent route (older body) falls back to pasting a key.
enum OnePasswordKeyList: Equatable {
    case loading, loaded([OnePasswordKey]), failed, unsupported

    static func after(_ error: Error) -> OnePasswordKeyList {
        if case .httpStatus(404, _, _)? = error as? BellAPIError { return .unsupported }
        return .failed
    }
}
struct FeatureSettingsResponse: Decodable {
    let settings: [FeatureSetting]
    /// 欠けている時は、この版のサーバーが要約のAIの設定を持たない。未設定（revision・selectionともnull）とは別。
    let backgroundAgent: BackgroundAgentRecord?
    /// a365: the saved background-agent selection is a retired AI. nil = no notice.
    var backgroundAgentNotice: String? = nil
}
/// チーム全体で一人だけ、メンバーの仕事の要約を書くAIの設定。
struct BackgroundAgentRecord: Decodable, Equatable {
    let revision: String?
    let selection: BackgroundAgentSelection?
}
struct BackgroundAgentSelection: Codable, Equatable {
    let harness: String
    let model: String
    let reasoningEffort: String
}
struct BackgroundAgentUpdate: Encodable {
    let expectedRevision: String?
    let selection: BackgroundAgentSelection

    // 初回のexpectedRevisionはnullを明示する（キーの省略は入力不正）。
    func encode(to encoder: Encoder) throws {
        enum Key: String, CodingKey { case expectedRevision, harness, model, reasoningEffort }
        var container = encoder.container(keyedBy: Key.self)
        try container.encode(expectedRevision, forKey: .expectedRevision)
        try container.encode(selection.harness, forKey: .harness)
        try container.encode(selection.model, forKey: .model)
        try container.encode(selection.reasoningEffort, forKey: .reasoningEffort)
    }
}
struct BackgroundAgentResponse: Decodable { let backgroundAgent: BackgroundAgentRecord }

/// 振り分け専用 AI (`bellteam.routing-settings.v1`). Secret values are never returned.
struct RoutingSettings: Decodable, Equatable {
    static let schemaName = "bellteam.routing-settings.v1"
    static let path = "/api/settings/routing"

    struct Provider: Decodable, Equatable { let configured: Bool }
    struct Providers: Decodable, Equatable {
        let typesafe: Provider
        let gemini: Provider
    }
    struct Features: Codable, Equatable {
        var roomRouting: Bool
        var cloneOffload: Bool
    }
    struct Runtime: Decodable, Equatable {
        let state: String
        let activeProvider: String?
        let fallbackFrom: String?
        let fallbackReason: String?
        let cooldownUntil: String?
        let message: String?

        var showsFallbackNotice: Bool { state == "fallback" || state == "unavailable" }
    }

    let schema: String
    let revision: String
    let providers: Providers
    let priority: String
    let features: Features
    let runtime: Runtime
    let error: FeatureSettingError?

    var hasAnyKey: Bool { providers.typesafe.configured || providers.gemini.configured }

    var status: String {
        if !hasAnyKey { return "unconfigured" }
        return (features.roomRouting || features.cloneOffload) ? "enabled" : "disabled"
    }

    var badge: (text: String, symbol: String, tone: SettingsTone) {
        if error != nil { return (String(localized: "反映エラー"), "exclamationmark.triangle.fill", .orange) }
        return switch status {
        case "enabled": (String(localized: "有効"), "checkmark.circle.fill", .green)
        case "disabled": (String(localized: "オフ"), "pause.circle.fill", .gray)
        default: (String(localized: "未設定"), "circle.dashed", .gray)
        }
    }

    /// Formats ISO-8601 cooldownUntil in the device's local timezone (JST in Japan).
    static func formatCooldown(_ iso: String?) -> String? {
        guard let iso, !iso.isEmpty else { return nil }
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = parser.date(from: iso) ?? {
            parser.formatOptions = [.withInternetDateTime]
            return parser.date(from: iso)
        }()
        guard let date else { return nil }
        let formatter = DateFormatter()
        formatter.dateStyle = .none
        formatter.timeStyle = .short
        formatter.timeZone = .current
        return formatter.string(from: date)
    }

    /// Symmetric printable ASCII key check (`/^[\x21-\x7e]{1,512}$/u`, C6).
    static func isValidAPIKey(_ trimmed: String) -> Bool {
        guard (1...512).contains(trimmed.unicodeScalars.count) else { return false }
        return trimmed.unicodeScalars.allSatisfy { $0.value >= 0x21 && $0.value <= 0x7E }
    }

    static func hasKeyAfterEdit(configured: Bool, draft: String, clear: Bool) -> Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || (configured && !clear)
    }

    static func draftProblem(
        typesafeConfigured: Bool, typesafeDraft: String, typesafeClear: Bool,
        geminiConfigured: Bool, geminiDraft: String, geminiClear: Bool,
        roomRouting: Bool, cloneOffload: Bool
    ) -> String? {
        let ts = typesafeDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let gm = geminiDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        if !ts.isEmpty && !isValidAPIKey(ts) {
            return String(localized: "TypeSafe APIキーの形式が正しくありません（空白や改行を含まない半角英数記号・512文字以内）。")
        }
        if !gm.isEmpty && !isValidAPIKey(gm) {
            return String(localized: "Google Gemini 有料版 APIキーの形式が正しくありません（空白や改行を含まない半角英数記号・512文字以内）。")
        }
        let willHaveKey = hasKeyAfterEdit(configured: typesafeConfigured, draft: ts, clear: typesafeClear)
            || hasKeyAfterEdit(configured: geminiConfigured, draft: gm, clear: geminiClear)
        if (roomRouting || cloneOffload) && !willHaveKey {
            return String(localized: "振り分けを有効にするには、TypeSafe または Google Gemini 有料版の API キーを1つ以上登録してください。")
        }
        return nil
    }
}

struct RoutingSettingsResponse: Decodable { let routing: RoutingSettings }

struct RoutingSettingsUpdate: Encodable {
    let revision: String
    /// nil = unchanged (omitted), "" = clear, non-empty = set.
    let typesafeApiKey: String?
    /// nil = unchanged (omitted), "" = clear, non-empty = set.
    let geminiApiKey: String?
    let priority: String
    let features: RoutingSettings.Features

    func encode(to encoder: Encoder) throws {
        enum Key: String, CodingKey { case revision, typesafeApiKey, geminiApiKey, priority, features }
        var container = encoder.container(keyedBy: Key.self)
        try container.encode(revision, forKey: .revision)
        if let typesafeApiKey { try container.encode(typesafeApiKey, forKey: .typesafeApiKey) }
        if let geminiApiKey { try container.encode(geminiApiKey, forKey: .geminiApiKey) }
        try container.encode(priority, forKey: .priority)
        try container.encode(features, forKey: .features)
    }
}

struct RoutingSettingsUpdateResponse: Decodable {
    let routing: RoutingSettings
    let setting: FeatureSetting?
}

struct FeatureSettingResponse: Decodable { let setting: FeatureSetting }
struct FeatureSettingUpdate: Encodable { let enabled: Bool; let values: [String: String] }
struct APIAcknowledgement: Decodable {}

struct MessageSendAcknowledgement: Decodable {
    let id: String?
    let deliveryId: String?

    func messageID(for target: ChatTarget) throws -> String {
        guard let value = target.isRoom ? id : deliveryId, !value.isEmpty else {
            throw BellAPIError.invalidResponse
        }
        return value
    }
}

struct ImagePayload: Encodable {
    let mime: String
    let data: String
}

struct FilePayload: Encodable {
    let name: String
    let mime: String
    let data: String
}

/// 履歴の添付ファイル（forward.md "Files"）。本体の保存先は渡らず、名前だけ見せる。
struct MessageFile: Decodable, Equatable {
    let name: String
    let size: Int?
}

struct SendMessageBody: Encodable {
    let message: String
    let images: [ImagePayload]
    /// 画像以外の添付。無い時は送らない。
    var files: [FilePayload]? = nil
    let targets: [String]?
    /// Room v2 send mode (rooms.md): default / member / all / auto. Omitted outside a room and for the default.
    var mode: String? = nil
    /// conversation reply.md: the id of the picked item of this conversation. Omitted when the send is not a reply.
    var replyTo: String? = nil
    /// conversation clone-chat.md: a direct post to a clone. Omitted for main.
    var cloneId: String? = nil
    /// conversation reply.md "Quoting a selected part": the selected text as shown. The offset hint is omitted because the text is rendered Markdown.
    var replyQuote: ReplyQuoteBody? = nil
    /// conversation forward.md: which existing message to copy. The server builds the text; the client sends only where it is.
    var forward: ForwardBody? = nil

    private enum CodingKeys: String, CodingKey {
        case message, images, files, targets, mode, forward
        case replyTo = "reply_to", replyQuote = "reply_quote", cloneId = "clone_id"
    }
}

struct ForwardBody: Encodable, Equatable {
    struct Source: Encodable, Equatable { let kind: String; let id: String }
    let source: Source
    let messageID: String

    private enum CodingKeys: String, CodingKey { case source; case messageID = "message_id" }
}

struct ReplyQuoteBody: Encodable, Equatable {
    let text: String
}

struct SecretRequest: Decodable, Identifiable, Equatable {
    let id: String
    /// nil for an Owner terminal-key request (terminals #811), which has no Bot sender.
    let botId: String?
    let roomId: String?
    let toolId: String
    let label: String
    let message: String
    let status: String
    let notification: String?
    /// `terminal.ssh` | `terminal.sudo` for a terminal key; absent for Bot requests.
    var purpose: String?
    /// usage secret credentials: 1Password is offered first when connected. Absent on an older body (stored value only).
    var inputOptions: SecretInputOptions?
    /// usage #1025: `true` for a value used once and never stored; absent otherwise.
    var oneTime: Bool?

    private enum CodingKeys: String, CodingKey { case id, botId, roomId, toolId, label, message, status, notification, purpose, inputOptions, oneTime }

    /// Mika #855: the Mac's login password for one authorize-key run, `terminal.login`. Pasted into one hidden field and never stored.
    var isLoginPassword: Bool { purpose == "terminal.login" }
    static var loginPasswordText: String { String(localized: "このMacのログインパスワード（1回だけ使い、保存しません）") }
    /// A login password or a one-time value is typed only: no 1Password choice and no reference field, whatever `inputOptions` says.
    var isOneTime: Bool { oneTime == true }
    static var oneTimeText: String { String(localized: "1回だけ使い、使い終わったら消します。保存せず、会話にも送られません。") }
    var onePasswordOffered: Bool { !isLoginPassword && !isOneTime && inputOptions?.onePasswordAvailable == true }
    var opensWithOnePassword: Bool { onePasswordOffered && inputOptions?.opensWithOnePassword == true }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        botId = try c.decodeIfPresent(String.self, forKey: .botId)
        roomId = try c.decodeIfPresent(String.self, forKey: .roomId)
        // The keys route contract names only {id, label, inputOptions}; the rest defaults for that minimal body.
        toolId = try c.decodeIfPresent(String.self, forKey: .toolId) ?? ""
        label = try c.decode(String.self, forKey: .label)
        message = try c.decodeIfPresent(String.self, forKey: .message) ?? ""
        status = try c.decodeIfPresent(String.self, forKey: .status) ?? "pending"
        notification = try c.decodeIfPresent(String.self, forKey: .notification)
        purpose = try c.decodeIfPresent(String.self, forKey: .purpose)
        inputOptions = try? c.decodeIfPresent(SecretInputOptions.self, forKey: .inputOptions)
        oneTime = try? c.decodeIfPresent(Bool.self, forKey: .oneTime)
    }
}

struct SecretInputOptions: Decodable, Equatable {
    let preferred: String
    let onePasswordAvailable: Bool

    /// The source the card opens with: 1Password when connected and preferred, else the stored value.
    var opensWithOnePassword: Bool { onePasswordAvailable && preferred != "stored" }
}

/// What the secret card sends (usage http-api submit): a stored value or a 1Password reference.
enum SecretSubmission: Equatable {
    case value(String)
    case onePassword(reference: String)

    var body: [String: String] {
        switch self {
        case .value(let value): ["value": value]
        case .onePassword(let reference): ["source": "onepassword", "reference": reference]
        }
    }

    /// Same check as the Web card: a reference starts with op://; the server validates the full form.
    static func referenceProblem(_ reference: String) -> String? {
        reference.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("op://") ? nil : String(localized: "1Passwordの参照（op://で始まる）を入力してください。")
    }
}

struct SecretRequestResponse: Decodable { let request: SecretRequest }

struct OwnerQuestion: Decodable, Identifiable, Equatable {
    let id: String
    let botId: String
    let question: String
    let options: [String]
    let allowOther: Bool
    let status: String
    let answer: String?
}

struct OwnerAnswerBody: Encodable {
    let choice: String?
    let text: String?
}

struct OwnerQuestionResponse: Decodable { let question: OwnerQuestion }

struct EmptyBody: Encodable {}
