import Combine
import Foundation

/// 初期設定の後の公式認証。資格情報と認証端末はサーバーが所有する。
@MainActor
final class HarnessAuthenticationFlow: ObservableObject {
    let harness: HarnessAuthenticationOption
    /// 2ndアカウントの時だけ"2nd"。nilは1stで、従来の経路そのまま。
    let slot: String?
    /// Set: the login runs on this registered remote terminal (Owner only, never with a slot; `?terminalId=`). Nil: the BellTeam server itself.
    let terminalId: String?
    private let api: BellAPI
    @Published private(set) var auth: SetupAuthentication?
    /// The last `GET/POST /api/harness-auth/:h` answer: `removable` and `startWarning` come from it.
    @Published private(set) var snapshot: HarnessAuthenticationResponse?
    let machine = StateMachineRunner("harness-login.machine.json")
    private var watch: AnyCancellable?
    var started: Bool { machine.isIn("session.open") }
    var busy: Bool { !machine.isIn("operation.idle") }
    var needsRefresh: Bool { machine.isIn("answer.unknown") }
    /// 認証コードを送っている間だけ真。画面の段階「送っています」に使う。
    var sendingCode: Bool { machine.isIn("operation.sending") }
    private var requestSequence = 0

    init(harness: HarnessAuthenticationOption, api: BellAPI, slot: String? = nil, terminalId: String? = nil) {
        self.harness = harness
        self.slot = slot
        self.terminalId = terminalId
        self.api = api
        watch = machine.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }
    }

    /// The snapshot's warning when it carries the key (null = none, e.g. non-destructive Codex/Grok); an older server falls back to the row.
    var startWarning: String? { snapshot?.hasStartWarning == true ? snapshot?.startWarning : harness.startWarning }
    var startTerms: String? { snapshot?.startTerms ?? harness.startTerms }
    var needsStartConfirmation: Bool { harness.needsStartConfirmation(auth, warning: startWarning) }
    /// Hidden when the server says false. An older server (no key) keeps the legacy rule: not on a remote terminal.
    var canRemove: Bool { snapshot?.removable ?? harness.removable ?? (terminalId == nil) }
    /// サーバーに公式認証の端末が開いているか。旧本体はsession_idを返さないので、この画面で始めたかで補う。
    var sessionOpen: Bool { started || auth?.sessionId != nil }
    var progress: AuthenticationProgress { AuthenticationProgress(auth, loaded: auth != nil, sending: sendingCode) }
    private var path: String { route("") }
    private var query: String { Self.query(slot: slot, terminalId: terminalId) }
    /// `?slot=` and `?terminalId=` are mutually exclusive on the server; a terminal wins here.
    static func query(slot: String?, terminalId: String?) -> String {
        if let terminalId { return "?terminalId=" + (terminalId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? terminalId) }
        return slot.map { "?slot=\($0)" } ?? ""
    }
    private func route(_ suffix: String) -> String { "/api/harness-auth/\(harness.id)\(suffix)\(query)" }

    func refresh() async throws {
        guard !busy else { throw BellAPIError.server(String(localized: "認証の処理が終わってから操作してください。")) }
        requestSequence += 1
        try await perform { try await api.get(path) }
        machine.take("REFRESHED")
    }

    // 待っている間の照会では、入力欄を無効にしない。利用者の操作が始まったら照会Taskを取り消す。
    func poll() async throws {
        guard !busy && !needsRefresh else { return }
        requestSequence += 1
        let sequence = requestSequence
        let next: HarnessAuthenticationResponse
        do { next = try await api.get(path) }
        catch {
            if sequence != requestSequence || busy || needsRefresh { return }
            throw error
        }
        try Task.checkCancellation()
        if !busy && !needsRefresh && sequence == requestSequence { apply(next) }
    }

    /// The server refuses a start with terms unless `termsShown`: pass true only after the user agreed to `startTerms`.
    func start(termsShown: Bool = false) async throws {
        try await perform(mutation: true) {
            let next: HarnessAuthenticationResponse = termsShown
                ? try await api.post(route("/start"), body: ["terms_shown": true])
                : try await api.post(route("/start"), body: SetupEmptyBody())
            machine.take(next.auth?.status != .authenticated ? "OPENED" : "CLOSED")
            return next
        }
    }

    /// Owner-only deletion of the saved login. Claude: integration DELETE /api/accounts/claude/:slot/login (1st when no slot); the other AIs: HarnessAuth POST remove, which answers the signed-out snapshot.
    func remove() async throws {
        try await perform(mutation: true) {
            if harness.id == "claude", snapshot?.removable == nil {
                try await api.delete("/api/accounts/claude/\(slot ?? "1st")/login")
                machine.take("CLOSED")
                return try await api.get(path)
            }
            let next: HarnessAuthenticationResponse = try await api.post(route("/remove"), body: SetupEmptyBody())
            machine.take("CLOSED")
            return next
        }
    }

    func respond(_ response: AuthenticationReply.Response, for ui: AuthenticationUI) async throws {
        guard !needsRefresh, auth?.authUi == ui, let reply = ui.reply(response) else {
            throw BellAPIError.server(String(localized: "認証画面が更新されました。状態を確認してから操作してください。"))
        }
        do {
            try await perform("SEND_CODE", mutation: true) {
                try await api.submitHarnessAuthenticationInput(harness: harness.id, slot: slot, terminalId: terminalId, body: reply)
            }
        } catch {
            machine.take("UNCONFIRMED")
            throw error
        }
    }

    /// Live screen input. Not busy-gated (keys come fast and the field must keep focus); the answer is the fresh snapshot, and the sequence bump drops an older poll.
    func sendTerminal(text: String? = nil, submit: Bool? = nil, key: String? = nil) async throws {
        guard let sessionId = auth?.sessionId else { throw BellAPIError.server(String(localized: "認証画面が更新されました。状態を確認してから操作してください。")) }
        requestSequence += 1
        let next = try await api.submitHarnessAuthenticationInput(harness: harness.id, slot: slot, terminalId: terminalId,
                                                                   body: AuthenticationTerminalInput(sessionId: sessionId, text: text, submit: submit, key: key))
        apply(next)
    }

    func cancel() async throws {
        try await perform(mutation: true) {
            let _: HarnessAuthenticationResponse = try await api.post(route("/cancel"), body: SetupEmptyBody())
            machine.take("CLOSED")
            return try await api.get(path)
        }
    }

    private func perform(_ begin: String = "BEGIN", mutation: Bool = false, _ action: () async throws -> HarnessAuthenticationResponse) async throws {
        guard machine.take(begin) else { throw BellAPIError.server(String(localized: "認証の処理が終わってから操作してください。")) }
        defer { machine.take("END") }
        if mutation { requestSequence += 1 }
        let next = try await action()
        apply(next)
    }

    private func apply(_ next: HarnessAuthenticationResponse) {
        snapshot = next
        auth = next.auth
        if auth?.status == .authenticated { machine.take("CLOSED") }
    }
}
