import Combine
import SwiftUI

// 決裁箱拡張のアプリ契約 `/api/approvals/*`（docs/architecture/modules/approval-box-extension/contract/approvals-contract.md）。
// アプリは決裁箱の本体を直接呼ばない。IDは通信にだけ使い、画面には出さない。

// MARK: Contract types (additive: unknown fields are ignored)

struct ApprovalsSummary: Decodable, Equatable {
    static let schema = "bellteam.approvals-summary.v1"
    struct ByOrigin: Decodable, Equatable { let bellteam: Int; let external: Int }
    let schema: String
    let pending: Int
    let urgent: Int
    let held: Int
    let answeredToday: Int
    let filedToday: Int
    let byOrigin: ByOrigin
}

struct ApprovalOption: Decodable, Equatable, Identifiable {
    let id: String
    let label: String
    let recommended: Bool
}

struct ApprovalAttachment: Decodable, Equatable, Identifiable {
    let id: String
    let name: String
    let contentType: String
    let size: Int
    let sha256: String
}

struct ApprovalAnswer: Decodable, Equatable {
    let optionId: String?
    let text: String?
    let attachments: [ApprovalAttachment]
    let answeredAt: String?
    var secretSubmitted: Bool? = nil
}

struct ApprovalAmended: Decodable, Equatable {
    let `is`: Bool
    let fields: [String]
    let note: String?
    let at: String?
}

struct ApprovalHistoryEntry: Decodable, Equatable {
    let at: String
    let kind: String
    let by: String?
    let note: String?
    let fields: [String]?
}

struct ApprovalOrigin: Decodable, Equatable {
    let kind: String
    let client: String?
    let tool: String?
    let sessionLabel: String?
    let via: String?

    var isBellTeam: Bool { kind == "bellteam" }
    /// unknown counts as external for drawing, linking and the filter (screen-spec 「Decisions from outside BellTeam」).
    var isExternal: Bool { !isBellTeam }
    var toolName: String { kind == "unknown" ? String(localized: "出どころ不明") : (tool?.isEmpty == false ? tool! : String(localized: "その他")) }
    /// 「Claude Code · Macのレシート整理」; unknown origin is just 「出どころ不明」.
    var line: String {
        if kind == "unknown" { return String(localized: "出どころ不明") }
        guard let label = sessionLabel, !label.isEmpty else { return toolName }
        return "\(toolName) · \(label)"
    }
    var viaText: String { via == "remote" ? String(localized: "リモート接続") : (via == "connector" ? String(localized: "コネクタ") : "") }
    /// SF Symbol of the tool tile: terminal for the CLIs, chat for the chat apps, globe for the rest.
    var tileSymbol: String {
        switch client ?? "" {
        case "claude-code", "codex", "cursor", "grok", "antigravity": "terminal"
        case "claude.ai", "chatgpt": "bubble.left"
        default: "globe"
        }
    }
}

extension ApprovalOrigin {
    /// approvals-contract.md 「How origin.kind is decided」 (fixtures contract/fixtures/origin-cases.json): the bot id in the roster, else the AI's own name equal to a member's name -> bellteam;
    /// else a client or session label -> external; else unknown. Visibility never depends on it.
    static func classify(_ r: PeerDecisionRecord, roster: [ApprovalRosterMember]) -> (ApprovalOrigin, ApprovalRequester?) {
        func origin(_ kind: String) -> ApprovalOrigin {
            ApprovalOrigin(kind: kind, client: r.client.isEmpty ? nil : r.client, tool: r.client.isEmpty ? nil : ApprovalDecision.toolName(r.client), sessionLabel: r.sessionLabel.isEmpty ? nil : r.sessionLabel, via: r.via.isEmpty ? nil : r.via)
        }
        if let id = r.requesterBotId, let bot = roster.first(where: { $0.id == id }) { return (origin("bellteam"), ApprovalRequester(botId: bot.id, name: bot.name)) }
        if let name = r.requester, let bot = roster.first(where: { $0.name == name }) { return (origin("bellteam"), ApprovalRequester(botId: bot.id, name: bot.name)) }
        return (origin(r.client.isEmpty && r.sessionLabel.isEmpty ? "unknown" : "external"), nil)
    }
}

struct ApprovalRosterMember: Equatable { let id: String; let name: String }

struct ApprovalRequester: Decodable, Equatable { let botId: String?; let name: String? }

struct ApprovalLinkTask: Decodable, Equatable {
    let title: String
    let state: String
    let cardId: String?
}

struct ApprovalLink: Decodable, Equatable {
    struct Chart: Decodable, Equatable { let name: String; let projectId: String }
    let state: String
    let chart: Chart
    let task: ApprovalLinkTask
    let previous: [ApprovalLinkTask]
    let next: [ApprovalLinkTask]
}

struct ApprovalDecision: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
    let context: String
    let options: [ApprovalOption]
    let urgency: String
    let deadline: String?
    let status: String
    let answer: ApprovalAnswer?
    let delivery: String?
    let resumePhrase: String
    let version: Int
    let createdAt: String
    let updatedAt: String
    let cancelReason: String?
    let amended: ApprovalAmended
    let history: [ApprovalHistoryEntry]
    let requestAttachments: [ApprovalAttachment]
    let origin: ApprovalOrigin
    let requester: ApprovalRequester?
    let link: ApprovalLink?
    /// The link lookup answered 404 (nothing to link yet): the card says so instead of 「つなげています」. Nil/false = not looked up yet.
    var linkMissing: Bool?
    /// Approval Box `input_mode`: "secret" draws a masked entry instead of options.
    var inputMode: String? = nil
    var isSecret: Bool { inputMode == "secret" }

    var isPending: Bool { status == "pending" }
    var isHeld: Bool { status == "held" }
    var isOpen: Bool { isPending || isHeld }
    var isUrgent: Bool { urgency == "high" }
    var recommended: ApprovalOption? { options.first { $0.recommended } }
    /// Who the answer goes to: the filing BellTeam member, else the tool.
    var addressee: String {
        if origin.isBellTeam, let name = requester?.name, !name.isEmpty { return name }
        return origin.toolName
    }
    /// 「工程表「…」が、この回答を待っています」 and the other notes of a card (screen-spec 一覧).
    var linkNote: String {
        guard let link else {
            if origin.isExternal { return String(localized: "工程表とはつながっていません") }
            return linkMissing == true ? String(localized: "この決裁に合う工程は、工程表に見つかっていません") : String(localized: "工程表につなげています")
        }
        if link.task.state == "done" || link.state == "closed" { return String(localized: "工程はすでに済みです。この決裁は、まだ答えられます。") }
        return String(localized: "工程表「\(link.task.title)」が、この回答を待っています")
    }
    var linkIsMuted: Bool { link == nil }
}

struct ApprovalsList: Decodable { let items: [ApprovalDecision]; let nextCursor: String? }

// MARK: Words (every sentence the Owner reads; screen-spec 「Answer outcomes」)

enum ApprovalText {
    static var reconnect: String { String(localized: "決裁箱に再接続しています…") }
    static var empty: String { String(localized: "決裁はありません。AIが判断を求めると、ここに並びます。") }
    static var noDone: String { String(localized: "まだ済んだ決裁はありません。") }
    static var sendFailed: String { String(localized: "いまは送れませんでした。答えは残っています。少し待って、もう一度押してください。") }
    static var conflict: String { String(localized: "内容が直されました。もう一度確かめてください。") }
    static var closedElsewhere: String { String(localized: "別の端末ですでに答えられています。") }
    static var secretSent: String { String(localized: "秘密情報を送りました。内容はこの端末に残していません。") }
    static var secretCancelled: String { String(localized: "キャンセルしました。") }
    static var secretUnknown: String { String(localized: "送れたか確かめられませんでした。決裁の状態を確かめて、必要なら入力し直してください。") }
    static var secretRefused: String { String(localized: "送れませんでした。入力した内容は残していないので、もう一度入力してください。") }
    static var cancelFailed: String { String(localized: "キャンセルできたか確かめられませんでした。決裁の状態を確かめてください。") }
    static var held: String { String(localized: "保留中です。戻すまで工程は待ちます") }
    static var heldExternal: String { String(localized: "保留中です") }

    /// From the decision as it is now (screen-spec 'Answer outcomes'): grey while the server has not reported a delivery, the paste request only for a reported `unknown`.
    static func answerBanner(_ d: ApprovalDecision) -> (text: String, tone: SettingsTone) {
        let who = d.addressee
        switch d.delivery {
        case "delivered", "fetched": return (String(localized: "答えました。\(who)に届きました。"), .green)
        case "waiting": return (String(localized: "答えました。\(who)が会話に戻ると受け取ります。"), .violet)
        case "unknown":
            let next = d.link == nil ? "" : String(localized: "工程は済みになったので、次の担当にはこちらから知らせます。")
            return (String(localized: "答えは保存しました。ただ、\(who)に届いたかを確かめられませんでした。\(next)念のため、再開の文を\(who)の会話に貼ってください。"), .orange)
        default: return (String(localized: "答えました。\(who)への届きを確かめています。"), .gray)
        }
    }

    /// 「「◯◯」で答えますか？ …」
    static func confirm(label: String, d: ApprovalDecision) -> String {
        let head = String(localized: "「\(label)」で答えますか？")
        if let link = d.link { return String(localized: "\(head) 答えると、\(d.addressee)が続きに進み、工程「\(link.task.title)」が済みになります。") }
        return String(localized: "\(head) 答えると、\(d.origin.isExternal ? d.origin.toolName : d.addressee)に届きます。")
    }

    static func originCaption(_ d: ApprovalDecision) -> String {
        if d.origin.isBellTeam, let name = d.requester?.name, !name.isEmpty { return name }
        return d.origin.line
    }

    static func filter(hidden: Int) -> String { String(localized: "外部の決裁 \(hidden)件を隠しています。") }

    static func deadline(_ value: String?) -> String? {
        guard let date = LatticeTime.date(value) else { return nil }
        let day = LatticeTime.dayHeading(date, now: Date())
        let dayPart = day == String(localized: "今日") ? "" : day + " "
        return String(localized: "期限 \(dayPart)\(LatticeTime.clockText(value))")
    }
}

// MARK: Records as the view's decisions

extension ApprovalDecision {
    /// A decision as the embedded client holds it. With a link (the id-level lookup found the engine's row) it is BellTeam's own decision; without one it counts as external.
    init(record r: PeerDecisionRecord, link: ApprovalLink? = nil, linkMissing: Bool? = nil, roster: [ApprovalRosterMember] = []) {
        let (origin, requester) = ApprovalOrigin.classify(r, roster: roster)
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let answer = r.answer.map {
            ApprovalAnswer(optionId: $0.optionId, text: $0.text, attachments: [], answeredAt: iso.string(from: $0.answeredAt), secretSubmitted: $0.secretSubmitted)
        }
        self.init(id: r.id, title: r.title, context: r.context,
                  options: r.options.map { ApprovalOption(id: $0.id, label: $0.label, recommended: $0.id == r.recommendation) },
                  urgency: r.urgency, deadline: r.deadline.map(iso.string(from:)), status: r.status, answer: answer,
                  delivery: r.delivery, resumePhrase: r.resumePhrase ?? "", version: r.version,
                  createdAt: iso.string(from: r.createdAt), updatedAt: iso.string(from: r.updatedAt), cancelReason: r.cancelReason,
                  amended: ApprovalAmended(is: false, fields: [], note: nil, at: nil), history: [],
                  requestAttachments: r.attachments.map {
                      ApprovalAttachment(id: $0.id, name: $0.name, contentType: $0.contentType, size: $0.size,
                                         sha256: $0.sha256 ?? "")
                  },
                  origin: origin, requester: requester, link: link, linkMissing: linkMissing, inputMode: r.inputMode)
    }

    static func toolName(_ client: String) -> String {
        ["claude-code": "Claude Code", "codex": "Codex", "cursor": "Cursor", "grok": "Grok", "antigravity": "Antigravity", "claude.ai": "Claude", "chatgpt": "ChatGPT"][client] ?? String(localized: "その他")
    }
}

// MARK: Model

/// 決裁箱の画面の状態と操作。中身は ApprovalBoxLink の決裁（子の端末として決裁箱へつないだ部品が読む決裁）から描く。つなぎの状態は ApprovalBoxLink が持つ。
@MainActor
final class ApprovalsModel: ObservableObject {
    enum Gate: Equatable { case loading, ready, reconnecting, join, notEntitled, updateRequired, adding }
    struct Note: Equatable { let text: String; let tone: SettingsTone }
    enum Choice: Equatable { case option(String), text }
    /// What the Owner has typed for one decision. Memory only; a typed secret is never here.
    @MainActor struct AnswerInput {
        /// nil: nothing was chosen yet.
        private var form: StateMachineRunner?
        private var option = ""
        var draft = ""; var comment = ""; var files: [PendingFile] = []

        init(choice: Choice? = nil, draft: String = "", comment: String = "", files: [PendingFile] = []) {
            self.draft = draft; self.comment = comment; self.files = files
            if let choice { choose(choice) }
        }

        var choice: Choice? {
            guard let form else { return nil }
            return form.isIn("confirming") ? .option(option) : form.isIn("writing") ? .text : nil
        }

        mutating func choose(_ choice: Choice) {
            let form = form ?? StateMachineRunner("approval-answer-form.machine.json")
            if case .option(let id) = choice { option = id; form.take("PICKED") } else { form.take("WRITE_CHOSEN") }
            self.form = form
        }

        mutating func stop() {
            form?.take("STOPPED")
            draft = ""; comment = ""; files = []
        }

        mutating func amended() { form?.take("AMENDED") }
        mutating func optionGone() { form?.take("OPTION_GONE") }
    }

    let link: ApprovalBoxLink
    @Published private(set) var gate: Gate = .loading
    @Published private(set) var summary: ApprovalsSummary?
    @Published private(set) var open: [ApprovalDecision] = []
    @Published private(set) var done: [ApprovalDecision] = []
    @Published private(set) var doneCursor: String?
    @Published private(set) var doneLoaded = false
    /// Each decision's send. A decision without an entry is idle.
    @Published private var sends: [String: StateMachineRunner] = [:]
    var sending: Set<String> { Set(sends.keys) }

    /// False: the decision's state has nothing for this event.
    @discardableResult
    private func step(_ id: String, _ event: String) -> Bool {
        let send = sends[id] ?? StateMachineRunner("approval-send.machine.json")
        let taken = send.take(event)
        sends[id] = send.isIn("idle") ? nil : send
        return taken
    }

    @Published private(set) var notes: [String: Note] = [:]
    /// decision id -> typed input, so it never follows the view to another decision (approvals.md).
    @Published var inputs: [String: AnswerInput] = [:]
    /// The view's read task is keyed on this: a re-read replaces the running one, never runs beside it.
    @Published private(set) var readRequest = 0
    /// Set by 決裁を開く from a chart's 詳細; the screen takes it and selects that decision.
    @Published var openRequest: String?

    /// Decisions that left 待ち/保留 in this session (answered here): their 詳細 stays on screen until the Owner closes it.
    private var settled: [String: ApprovalDecision] = [:]
    private var subscriptions: [AnyCancellable] = []
    private var records: [PeerDecisionRecord] = []
    private var linkState: ApprovalBoxLink.State = .join
    private var previewing = false
    /// The BellTeam members the origin rule matches against (the member list the app already holds).
    private var roster: [ApprovalRosterMember] = []
    /// decision id -> the accepted send that waits for its record to leave the status it was sent from.
    private var awaiting: [String: (status: String, done: CheckedContinuation<Void, Never>)] = [:]
    /// decision id -> the engine's answer at the time: a link, or nil for 404 (external / not linked yet).
    private var links: [String: (link: ApprovalLink?, at: Date)] = [:]
    private let resolver = ApprovalLinkResolver()
    static let linkRetry: TimeInterval = 30

    init(link: ApprovalBoxLink? = nil) {
        let link = link ?? ApprovalBoxLink()
        self.link = link
        link.$state.sink { [weak self] in guard self?.previewing != true else { return }; self?.linkState = $0; self?.refreshGate() }.store(in: &subscriptions)
        link.$decisions.sink { [weak self] in guard self?.previewing != true else { return }; self?.apply($0) }.store(in: &subscriptions)
    }

    var pendingCount: Int { summary?.pending ?? open.filter(\.isPending).count }
    var stale: Bool { gate == .reconnecting }
    var entrySubtitle: String { pendingCount == 0 && summary != nil ? String(localized: "待っている決裁はありません") : String(localized: "あなたの回答を待っています") }

    /// 読み直す: a live session is left alone; anything else tries again at once.
    func reread() {
        readRequest &+= 1
        if link.state != .live { link.retryNow() }
    }

    #if DEBUG
    /// `-bellbot-preview-approvals-joining`: the component holds decisions and has stepped back to joining (retryNow / pull to refresh), through the real gate and window.
    func setPreviewJoining(_ state: ApprovalBoxLink.State = .joining) {
        previewing = true
        let now = Date()
        func record(_ id: String, _ title: String, urgency: String = "normal", context: String = "背景") -> PeerDecisionRecord {
            PeerDecisionRecord(id: id, title: title, context: context, options: [.init(id: "a", label: "はい"), .init(id: "b", label: "いいえ")], recommendation: "a", urgency: urgency, deadline: nil,
                               client: "claude-code", sessionLabel: "Macのレシート整理", via: "peer", status: "pending", answer: nil, cancelReason: nil, createdAt: now, updatedAt: now, version: 1)
        }
        linkState = state
        var first = record("p1", "請求の自動更新を有効にしますか？", urgency: "high", context: state == .live ? "更新を有効にすると、毎月の支払いが自動になります。\n\n止める時はいつでも戻せます。" : "背景")
        if state == .live { first.requesterBotId = "bot-one" }
        apply([first, record("p2", "古いブランチを削除してよいですか？")])
    }

    /// A preview has no component to answer, so the record itself moves to answered (ApprovalsUITests).
    private func previewAnswer(_ id: String, optionId: String?, text: String?) -> ApprovalWriteOutcome {
        apply(records.map { r in
            guard r.id == id else { return r }
            let now = Date()
            return PeerDecisionRecord(id: r.id, title: r.title, context: r.context, options: r.options, recommendation: r.recommendation, urgency: r.urgency, deadline: r.deadline,
                                      client: r.client, sessionLabel: r.sessionLabel, via: r.via, status: "answered", answer: .init(optionId: optionId, text: text, answeredAt: now),
                                      cancelReason: nil, createdAt: r.createdAt, updatedAt: now, version: r.version + 1, requesterBotId: r.requesterBotId, delivery: "delivered")
        })
        return .accepted
    }
    #endif

    private func refreshGate() {
        let was = gate
        gate = Self.gate(of: linkState, hasCards: !records.isEmpty)
        if gate == .join, was != .join { inputs = [:] }  // left the box: nothing typed for it is kept
    }

    /// `joining` with decisions in hand (the component steps back to it on every retry) keeps the last cards on screen, dimmed; the spinner is for when there is nothing to show.
    static func gate(of state: ApprovalBoxLink.State, hasCards: Bool = false) -> Gate {
        switch state {
        case .join: .join
        case .joining: hasCards ? .reconnecting : .loading
        case .notEntitled: .notEntitled
        case .updateRequired: .updateRequired
        case .adding: .adding
        case .live: .ready
        case .reconnecting: .reconnecting
        }
    }

    /// Keeps the entry count and the screen current while the app is in front (a started link is left alone), and the 工程表とのつながり of each decision current.
    func run(api: BellAPI) async {
        link.start()
        while !Task.isCancelled {
            await refreshLinks(api: api)
            try? await Task.sleep(for: .seconds(Self.linkRetry))
        }
    }

    /// One lookup per decision that is open or recent: the engine is asked each round, the chart only when its answer changed (ApprovalLinkResolver.readsChart); a 404 is asked again after \(Int(linkRetry)) s (the engine links at its own cadence).
    func refreshLinks(api: BellAPI) async {
        let wanted = records.filter { $0.canAnswer || Date().timeIntervalSince($0.updatedAt) < 3600 }.prefix(60)
        var changed = false
        for r in wanted {
            if let known = links[r.id], known.link == nil, Date().timeIntervalSince(known.at) < Self.linkRetry { continue }
            if take(await resolver.lookup(r.id, api: api), for: r.id) { changed = true }
            if Task.isCancelled { return }
        }
        if changed { rebuild() }
    }

    /// The Owner opened this decision: its card is drawn from the chart as it is now.
    func refreshLink(_ id: String, api: BellAPI) async {
        guard records.contains(where: { $0.id == id }) else { return }
        if take(await resolver.lookup(id, api: api, opened: true), for: id) { rebuild() }
    }

    /// Keeps the lookup's answer; true when what the screen draws changed.
    private func take(_ outcome: ApprovalLinkResolver.Outcome, for id: String) -> Bool {
        let known = links[id]
        switch outcome {
        case .linked(let l): links[id] = (l, Date()); return known?.link != l
        case .notLinked: links[id] = (nil, Date()); return known == nil || known?.link != nil
        case .unknown: return false
        }
    }

    // MARK: Local state

    func setRoster(_ bots: [Bot]) {
        let next = bots.map { ApprovalRosterMember(id: $0.id, name: $0.name) }
        guard next != roster else { return }
        roster = next
        rebuild()
    }

    func apply(_ records: [PeerDecisionRecord]) {
        let wasOpen = Set(self.records.filter { !Self.isClosed($0) }.map(\.id))
        self.records = records
        for r in records {
            // Closed: what was typed and an old failure note are stale.
            if Self.isClosed(r) { inputs[r.id] = nil; if wasOpen.contains(r.id) { notes[r.id] = nil; BellCrashContext.shared?.note(.approval_answered) } }
            else if case .option(let option) = inputs[r.id]?.choice, !r.options.contains(where: { $0.id == option }) { inputs[r.id]?.optionGone() }
        }
        refreshGate()
        rebuild()
        for (id, wait) in awaiting where !shows(id, status: wait.status) {
            awaiting[id] = nil
            wait.done.resume()
        }
    }

    private static func isClosed(_ r: PeerDecisionRecord) -> Bool { r.status == "answered" || r.status == "cancelled" }
    private func isClosed(_ id: String) -> Bool { records.contains { $0.id == id && Self.isClosed($0) } }

    /// A failure that arrives after the decision closed says nothing: the answered block does.
    private func fail(_ id: String, _ text: String, _ tone: SettingsTone = .orange) {
        if !isClosed(id) { notes[id] = Note(text: text, tone: tone) }
    }

    private func shows(_ id: String, status: String) -> Bool { records.contains { $0.id == id && $0.status == status } }

    /// An accepted send stays "sending" until the screen's record moves on, so the form is never enabled in between.
    private func recordLeft(_ d: ApprovalDecision) async {
        guard shows(d.id, status: d.status) else { return }
        await withCheckedContinuation { awaiting[d.id] = (d.status, $0) }
    }

    private func rebuild() {
        let all = records.map { r in
            let known = links[r.id]
            return ApprovalDecision(record: r, link: known?.link, linkMissing: known.map { $0.link == nil }, roster: roster)
        }
        let tokyo = LatticeTime.tokyo
        let today = tokyo.startOfDay(for: Date())
        let isToday = { (text: String?) in LatticeTime.date(text).map { tokyo.startOfDay(for: $0) == today } ?? false }
        let nextOpen = all.filter(\.isOpen).sorted(by: Self.precedes)
        let nextDone = all.filter { !$0.isOpen }.sorted { (LatticeTime.date($0.updatedAt) ?? .distantPast) > (LatticeTime.date($1.updatedAt) ?? .distantPast) }
        for d in all { settled[d.id] = d.isOpen ? nil : d }
        withAnimation(.spring(response: 0.45, dampingFraction: 0.82)) {
            open = nextOpen
            done = nextDone
            doneLoaded = true
            summary = ApprovalsSummary(schema: ApprovalsSummary.schema, pending: nextOpen.filter(\.isPending).count, urgent: nextOpen.filter(\.isUrgent).count,
                                       held: nextOpen.filter(\.isHeld).count, answeredToday: nextDone.filter { $0.status == "answered" && isToday($0.updatedAt) }.count,
                                       filedToday: all.filter { isToday($0.createdAt) }.count,
                                       byOrigin: .init(bellteam: 0, external: nextOpen.count))
        }
    }

    /// 済み is the device's own history: there is nothing more to load.
    func loadDone(more: Bool) async { doneLoaded = true }

    /// Approval Box's order: 急ぎ first, nearer 期限, older first.
    nonisolated static func insertionIndex(of d: ApprovalDecision, in list: [ApprovalDecision]) -> Int {
        list.firstIndex { !precedes($0, d) } ?? list.count
    }
    nonisolated static func precedes(_ a: ApprovalDecision, _ b: ApprovalDecision) -> Bool {
        if a.isUrgent != b.isUrgent { return a.isUrgent }
        let (da, db) = (LatticeTime.date(a.deadline), LatticeTime.date(b.deadline))
        if let da, let db, da != db { return da < db }
        if (da == nil) != (db == nil) { return da != nil }
        return (LatticeTime.date(a.createdAt) ?? .distantPast) < (LatticeTime.date(b.createdAt) ?? .distantPast)
    }

    func decision(_ id: String?) -> ApprovalDecision? {
        guard let id else { return nil }
        return (open + done).first { $0.id == id } ?? settled[id]
    }

    // MARK: Operations

    /// An answer: `optionId` for a button, `text` for 指示を書いて返す. The connector's ack decides what the person sees; the draft stays on anything but accepted.
    /// Not resent on its own: a failed send leaves the choice for the person to press again.
    /// True only when accepted; the screen clears what was typed only then.
    @discardableResult
    func answer(_ d: ApprovalDecision, optionId: String?, text: String?, files: [PendingFile] = []) async -> Bool {
        BellCrashContext.shared?.note(.approval_send)
        let accepted = await send(d) {
            #if DEBUG
            if self.previewing { return self.previewAnswer(d.id, optionId: optionId, text: text) }
            #endif
            return await self.link.answer(d.id, optionId: optionId, text: text, files: files)
        } accepted: { nil }  // the sentence is drawn from the live decision (answered(_:)), not saved from this pre-answer one
        if accepted { inputs[d.id] = nil }
        return accepted
    }

    /// The typed value arrives here only as an argument: it is sent once, never stored, logged or resent (an unknown result asks the person to look and type again).
    func submitSecret(_ d: ApprovalDecision, secret: String) async {
        await sendSecret(d, sent: ApprovalText.secretSent, unknown: ApprovalText.secretUnknown, refused: ApprovalText.secretRefused) { await self.link.submitSecret(d.id, secret: secret, version: d.version) }
    }

    func cancelSecret(_ d: ApprovalDecision) async {
        await sendSecret(d, sent: ApprovalText.secretCancelled, unknown: ApprovalText.cancelFailed, refused: ApprovalText.cancelFailed) { await self.link.cancelSecret(d.id, version: d.version) }
    }

    private func sendSecret(_ d: ApprovalDecision, sent: String, unknown: String, refused: String, _ work: () async -> ApprovalWriteOutcome) async {
        guard step(d.id, "PRESSED") else { return }  // a second press before the redraw
        BellCrashContext.shared?.note(.approval_secret)
        BellCrashContext.shared?.note(.approval_sending)
        notes[d.id] = nil
        defer { step(d.id, "FINISHED") }
        switch await work() {
        case .accepted: step(d.id, "ACCEPTED"); await recordLeft(d); notes[d.id] = Note(text: sent, tone: .green)
        case .draftKept: fail(d.id, unknown)
        case .closedElsewhere: fail(d.id, ApprovalText.closedElsewhere, .violet)
        case .stale: fail(d.id, ApprovalText.conflict, .violet)
        case .refused: fail(d.id, refused)
        }
    }

    func hold(_ d: ApprovalDecision, hold: Bool) async {
        BellCrashContext.shared?.note(.approval_hold)
        await send(d) { await self.link.hold(d.id, held: hold) } accepted: { nil }
    }

    @discardableResult
    func send(_ d: ApprovalDecision, _ work: () async -> ApprovalWriteOutcome, accepted: () -> (text: String, tone: SettingsTone)?) async -> Bool {
        guard step(d.id, "PRESSED") else { return false }  // a second press before the redraw
        BellCrashContext.shared?.note(.approval_sending)
        notes[d.id] = nil
        defer { step(d.id, "FINISHED") }
        switch await work() {
        case .accepted:
            step(d.id, "ACCEPTED")
            await recordLeft(d)
            if let banner = accepted() { notes[d.id] = Note(text: banner.text, tone: banner.tone) }
            return true
        case .closedElsewhere: fail(d.id, ApprovalText.closedElsewhere, .violet)
        case .stale: fail(d.id, ApprovalText.conflict, .violet)
        case .refused("too_large"): fail(d.id, String(localized: "ファイルは1つ20MBまでです。小さくして、もう一度送ってください。"))
        case .draftKept, .refused: fail(d.id, ApprovalText.sendFailed)
        }
        return false
    }
}

/// Quote written into the requester's composer (screen-spec "Copy and quote"; cases in contract/fixtures/quote-cases.json).
enum ApprovalQuote {
    static func quoteIntoDraft(_ draft: String, header: String, title: String, context: String) -> String {
        let title = title.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        var body = context.replacingOccurrences(of: "\r\n", with: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
        if body.unicodeScalars.count > 300 { body = String(String.UnicodeScalarView(body.unicodeScalars.prefix(300))) + "…" }
        var lines = [header.replacingOccurrences(of: "{title}", with: title)]
        if !body.isEmpty { lines += body.components(separatedBy: "\n") }
        let quote = lines.map { $0.isEmpty ? ">" : "> \($0)" }.joined(separator: "\n")

        var from = draft.startIndex
        while let found = draft.range(of: quote, options: .literal, range: from..<draft.endIndex) {
            let atLineStart = found.lowerBound == draft.startIndex || draft[..<found.lowerBound].last?.isNewline == true
            if atLineStart && !draft[found.upperBound...].hasPrefix("\n>") { return draft }
            from = draft.index(after: found.lowerBound)
        }
        let blank = draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return quote + "\n\n" + (blank ? "" : draft)
    }
}
