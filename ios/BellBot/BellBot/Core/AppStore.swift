import Foundation
import LoginBilling
import WebKit
import OSLog
import SwiftUI
import Combine
import Darwin

enum EventResource: Hashable {
    case all, bots, rooms, owner
}

/// 一覧の再取得の赤字と、それを立てた経路。対象を絞った再取得の成功は、自分が立てた赤字だけを消す。
struct MemberListRefreshError {
    private(set) var message: String?
    /// 対象を絞った再取得が立てた時の資源。nilは全件取得などが立てた赤字で、部分の成功では消さない。
    private(set) var eventResources: Set<EventResource>?

    mutating func clear() { message = nil; eventResources = nil }

    mutating func fullRefreshFailed(_ text: String) { message = text; eventResources = nil }

    mutating func eventRefreshFailed(_ text: String, resources: Set<EventResource>) {
        let fromFullRefresh = message != nil && eventResources == nil
        message = text
        if !fromFullRefresh { eventResources = (eventResources ?? []).union(resources) }
    }

    mutating func eventRefreshSucceeded(resources: Set<EventResource>) {
        guard let failed = eventResources, failed.isSubset(of: resources) else { return }
        clear()
    }
}

enum MemberListReadOrigin: String {
    case bootstrap, webLogin, guideCompletion, sceneForeground, sseAll, sseResources, homePull
    case conversationStop, conversationSend, ownerQuestionAnswer
    case ownerSave, avatarSave, avatarConfirmation, memberSave, deletionConfirmation
    case unspecified
}

private struct MemberListReadCallContext {
    let origin: MemberListReadOrigin
    let callContinuousTick: UInt64
    let appState: BellAppStateSnapshot

    static func capture(_ origin: MemberListReadOrigin, diagnostics: BellDiagnostics) -> Self {
        // 連続時計と状態snapshotは順に採る。境界で変われば原子的な同時状態ではない。
        let tick = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
        let state = diagnostics.requestAppStateSnapshot()
        return Self(origin: origin, callContinuousTick: tick, appState: state)
    }

    var log: String {
        "member_list_origin=\(origin.rawValue)"
            + "\nmember_list_call_continuous_ms=\(callContinuousTick / 1_000_000)"
            + "\nmember_list_app_state_at_call=\(appState.state)"
            + "\nmember_list_app_state_revision_at_call=\(appState.revision)"
            + "\nmember_list_app_state_changed_continuous_ms_at_call=\(appState.changedContinuousTick / 1_000_000)"
    }
}

@MainActor
final class AppStore: ObservableObject {
    enum Phase {
        case checking
        case setup
        case onboarding
        case signIn
        /// サーバーのセッションログイン（app-sessions.md）。modelはserverLoginが持つ。
        case serverLogin
        case ready
        case failure(String)
    }

    @Published var phase: Phase = .checking
    /// The server session is usable: device-role requests can be sent.
    var bodyReady: Bool {
        switch phase {
        case .onboarding, .ready: true
        default: false
        }
    }
    /// 「アカウントを削除」が終わった。最初の画面に戻った上で、結果を1回だけ伝える。
    @Published var accountDeleted = false
    /// 終えられなかった時の本文（どの部分が・なぜ）。設定の画面に残り、押し直しで続きから終える。
    @Published var accountDeletionFailure: String?
    @Published private(set) var serverURL: URL?
    /// F10: the free parts (guide-Bot setup, reading and JSON export) need no subscription; this lets a new device past the first screen for this launch.
    @Published var continuesWithoutSubscription = false
    /// 本体のログイン契約の探査結果（GET /api/session）。古い本体はnilで、従来のAccess経路を使う。
    private(set) var loginProbe: SessionResponse.Login?
    private(set) var sessionID: String?
    /// 接続先がホームの契約（GET /api/home/session）を持つ時の探査結果。無い本体はnilで、従来の経路を使う。
    private(set) var homeProbe: HomeProbe?
    @Published private(set) var serverLogin: ServerLoginModel?
    /// 入っているアプリ側: 承認待ち・アプリを追加・セッション一覧。
    private(set) lazy var serverSessions = ServerSessionsModel(api: api)
    /// ホームサーバーに入っている端末の一覧（a529a）。
    private(set) lazy var homeSessions = HomeSessionsModel(api: api)
    var usesHomeSessions: Bool { homeProbe?.enforced == true && api.sessionToken != nil }
    /// このサーバーがセッションで入る本体か（トークンがある、またはenforced）。
    var usesServerSessions: Bool { homeProbe == nil && (api.sessionToken != nil || loginProbe?.enforced == true) }
    /// 課金の確認（ライブラリのローカルの形）。サーバーも運営も入らない。
    let localAccount = LocalAccount(productId: BillingStore.configuration.productId)
    private var paidObserver: Any?
    /// 本体が今はセッションを判断できない（503 SESSION_STORE_UNAVAILABLE）。トークンは残し、1・2・4…30秒で読み直す。
    @Published private(set) var serverPreparing = false
    private var preparingDelay: TimeInterval = 1
    /// 起動の読み込みが失敗した後の自動再試行の待ち（1・2・4…30秒、成功で1へ戻る）。回数では打ち切らない。
    private var failureDelay: TimeInterval = 1
    @Published private(set) var bootstrapping = false
    private var preparingTask: Task<Void, Never>?
    @Published var setup: SetupResponse?
    @Published private(set) var setupAuthNeedsRefresh = false
    private var setupAuthRevision = 0
    private var setupReadSequence = 0
    private var setupAuthUpdating = false
    @Published var featureSettings: [FeatureSetting] = []
    /// Read again at each event-stream connect; kept in memory only.
    @Published var harnessList: HarnessList?
    /// nilは未取得か、サーバーが要約のAIの設定を持たない版。
    @Published var backgroundAgent: BackgroundAgentRecord?
    @Published var backgroundAgentNotice: String?
    @Published var terminals = TerminalDirectory()
    /// By terminal; no entry is ready (terminal-check.machine.json).
    @Published var terminalChecks: [String: StateMachineRunner] = [:]
    @Published var authMode = "local"
    var openLoginAutomatically = false
    var routingEnabled: Bool { featureSettings.first { $0.id == "routing" }?.status == "enabled" }
    var notificationsEnabled: Bool { featureSettings.first { $0.id == "notifications" }?.status == "enabled" }
    @Published var bots: [Bot] = [] {
        didSet {
            LatticePalette.roster = Dictionary(bots.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            LatticePictures.shared.set(bots: LatticePalette.roster.mapValues(\.avatar))
        }
    }
    /// a480: why the last pin/unpin failed; the lists show it in an alert.
    @Published var pinError: String?
    @Published private(set) var pendingBotDeletionIDs: Set<String> = []
    @Published var rooms: [Room] = []
    @Published var owner: Owner? { didSet { LatticePictures.shared.set(owner: owner?.avatar ?? "") } }
    @Published var eventRevision = 0
    /// Latest browser_session_opened event (no reload); the desktop workspace decides whether to show it.
    @Published var browserSessionOpened: BrowserSessionOpened?
    @Published private(set) var eventConnectionRevision = 0
    /// machine-stream.md "One read by id": the event connection on which this server answered an `ids` read without `by_ids`.
    /// It is a server from before that read, and is not asked again until the stream connects anew (a swapped server is met then).
    var rowsByIDUnansweredOn: Int?
    var answersRowsByID: Bool { rowsByIDUnansweredOn != eventConnectionRevision }
    let conversationChanges = PassthroughSubject<ChatTarget, Never>()
    let scheduleChanges = PassthroughSubject<Set<ChatTarget>, Never>()
    /// A job-title master or request change (topic "job-titles"), or a reconnect where anything may have changed.
    let jobTitleChanges = PassthroughSubject<Void, Never>()
    @Published private(set) var aiControl: AIControl?
    private let aiStop = StateMachineRunner("ai-stop.machine.json")
    private var aiStopWatch: AnyCancellable?
    var aiControlLoading: Bool { aiStop.isIn("read.reading") }
    var aiControlUpdating: Bool { aiStop.isIn("change.changing") }
    @Published private(set) var aiControlError: String?
    @Published var connectionError: String?
    private var refreshFailure = MemberListRefreshError()
    private var refreshRetryTask: Task<Void, Never>?
    private var eventsError: String?
    private var notificationError: String?
    @Published var selectedTab = 0 { didSet { if selectedTab != 0 { chatReturnTab = nil }; noteRoute() } }
    @Published var chatPath: [ChatTarget] = [] {
        didSet {
            // 相関図から開いた会話で戻ると相関図のタブへ帰る（work-graph behavior-spec.md「Tap or click on a member」）。
            if chatPath.isEmpty { _ = returnFromConversation() }
            noteRoute()
        }
    }
    /// Numbers only, for the layout record a watchdog kill leaves behind: tab, chat-stack depth, kind of the top chat (0 none, 1 member, 2 room).
    private func noteRoute() {
        let top = chatPath.last.map { if case .room = $0 { 2 } else { 1 } } ?? 0
        LayoutWatch.shared?.route(tab: selectedTab, depth: chatPath.count, top: top)
        let screen: BellCrashContext.Screen = if approvalsScreenOpen { .approvals } else {
            switch selectedTab {
            case 0: chatPath.isEmpty ? .chats : .conversation
            case 2: .settings
            case 5: .lattice
            case 6: .approvals
            default: .other
            }
        }
        BellCrashContext.shared?.note(screen: screen)
    }
    private var chatReturnTab: Int?
    /// A chart to open from a member's 「AIと操作」 (iPad/Mac); `LatticeHomeView` takes it and clears it.
    @Published var latticeOpenRequest: String?
    /// The card to open inside `latticeOpenRequest`'s chart (「工程表の工程を開く」 from a 決裁).
    @Published var latticeOpenCard: String?
    /// 決裁箱 (the Approval Box extension): one read path for the entry's count and the screen.
    let approvals = ApprovalsModel()
    /// 席の許可待ち (docs/architecture/modules/apple/seat-approvals.md). Rows read `seatApprovalBots`; the card reads the model.
    let seatApprovals = SeatApprovalsModel()
    @Published private(set) var seatApprovalBots: Set<String> = []
    /// iPhone: the 決裁箱 screen is pushed from 会話's list. iPad/Mac containers watch `approvalsRequest`.
    @Published var approvalsScreenOpen = false { didSet { noteRoute() } }
    @Published private(set) var approvalsRequest = 0
    private var drafts: [ChatTarget: ConversationDraft] = [:]
    // 編集値は再認証をまたいで保持する。文字入力でアプリ全体へ更新通知を出さない。
    var botEditorDrafts: [String: BotEditorDraft] = [:]
    var conversationPages: [ChatTarget: ConversationPage] = [:]
    /// Least recently remembered first; a page is up to 1000 rows, so only the last few conversations keep one.
    private var conversationPageOrder: [ChatTarget] = []
    static let conversationPageLimit = 8
    private(set) var conversationGeneration = 0
    var profileImageDrafts: [String: AvatarSelectionDrafts] = [:]
    @Published var notificationSecret: SecretRequest?
    private var pendingNotification: BellNotificationRoute?

    let api: BellAPI
    let webDataStore: WKWebsiteDataStore
    /// Workspace panels kept alive for the side pane (conversation.md「ワークスペース枠」).
    let panelCache = PanelWebCache()
    let billing: BillingStore
    let updates: UpdateStore
    @Published var updatePresented = false
    private(set) var pendingUpdateNotification: BellUpdateRoute?
    private var eventsTask: Task<Void, Never>?
    private var eventRefreshTask: Task<Void, Never>?
    private var eventRefreshResources: Set<EventResource> = []
    /// 一覧以外の読み直し。イベントの受信を止めないよう、受信とは別の1本にまとめる。
    enum SideRefresh: Hashable { case updates, settings, setup, aiControl, seatApprovals }
    private var sideRefreshTask: Task<Void, Never>?
    private var sideRefreshPending: Set<SideRefresh> = []
    private var foregroundTask: Task<Void, Never>?
    private var scenePhase: ScenePhase = .inactive
    private var checkingLogin = false
    private var aiControlEpoch = 0
    private var aiControlReadSequence = 0
    private struct AvatarCacheEntry: Equatable {
        let id: String
        let dataURL: String
        let version: String?
    }
    private struct AvatarRequest: Sendable {
        let inline: String
        let version: String?
        let previous: String?
        let previousVersion: String?
        let path: String
        let botID: String?
    }
    private var savedAvatarCacheServer: String?
    private var savedAvatarCacheEntries: [AvatarCacheEntry] = []

    func draft(for target: ChatTarget) -> ConversationDraft {
        if let draft = drafts[target] { return draft }
        let draft = ConversationDraft()
        drafts[target] = draft
        return draft
    }

    private func removeDraft(for target: ChatTarget) {
        drafts.removeValue(forKey: target)?.clear()
    }

    init(api suppliedAPI: BellAPI? = nil, billing suppliedBilling: BillingStore? = nil, webDataStore: WKWebsiteDataStore = .default()) {
        let saved = UserDefaults.standard.string(forKey: "bellbot.serverURL")
        let url = suppliedAPI == nil ? saved.flatMap { ServerOrigin.url($0) } : suppliedAPI?.baseURL
        serverURL = url
        api = suppliedAPI ?? BellAPI(baseURL: url)
        if suppliedAPI == nil, let url, let shared = try? ShareCredentials.load(), shared.serverURL == url.absoluteString {
            api.sessionToken = shared.sessionToken
        }
        self.webDataStore = webDataStore
        billing = suppliedBilling ?? BillingStore(api: api, account: localAccount)
        updates = UpdateStore(api: api)
        seatApprovals.$items.map { Set($0.map(\.botId)) }.removeDuplicates().assign(to: &$seatApprovalBots)
        aiStopWatch = aiStop.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }
        billing.onSetupRequired = { [weak self] in
            guard let self else { return }
            try await self.refreshSetup()
            guard self.setup?.phase == "ready", let guide = self.setup?.guideBotId else {
                self.phase = .onboarding
                return
            }
            self.selectedTab = 0
            self.chatPath = [.bot(guide)]
        }
        api.diagnostics.configure(serverURL: url)
        BellNotifications.shared.onOpen = { [weak self] route in
            self?.pendingNotification = route
            Task { await self?.openPendingNotification() }
        }
        BellNotifications.shared.onOpenUpdate = { [weak self] route in
            self?.pendingUpdateNotification = route
            Task { await self?.openPendingUpdateNotification() }
        }
        // 共有拡張はこの端末の購読確認の期限をKeychainから読む。変わるたびに書き直す。
        // @Published delivers the new value before localAccount.paid changes.
        paidObserver = localAccount.$paid.dropFirst().sink { [weak self] paid in self?.publishShareCredentials(paid: paid) }
    }

    /// 消した後に届いた古い応答を保存しないよう、取得を始めた時の世代と比べる。
    func remember(_ page: ConversationPage, for target: ChatTarget, generation: Int) {
        guard generation == conversationGeneration else { return }
        conversationPages[target] = page
        conversationPageOrder.removeAll { $0 == target }
        conversationPageOrder.append(target)
        while conversationPageOrder.count > Self.conversationPageLimit { conversationPages[conversationPageOrder.removeFirst()] = nil }
    }

    func clearConversationPages() {
        conversationGeneration += 1
        conversationPages.removeAll()
        conversationPageOrder.removeAll()
        WorkspacePathLinks.forget()
        panelCache.removeAll()
    }

    func setServerAddress(_ address: String) async throws {
        guard let url = ServerOrigin.url(address) else { throw BellAPIError.server(String(localized: "HTTPS、またはlocalhost・LANのHTTP接続先URLを入力してください。")) }
        if serverURL != url {
            botEditorDrafts.removeAll()
            clearConversationPages()
            profileImageDrafts.removeAll()
            pendingBotDeletionIDs.removeAll()
            resetAIControl()
            updates.reset()
            seatApprovals.reset()
        }
        // トークンはその接続先のものだけ。別の接続先へは持ち越さない。
        if serverURL != url { api.sessionToken = nil; sessionID = nil; loginProbe = nil; serverLogin = nil; homeProbe = nil }
        serverURL = url
        api.baseURL = url
        api.diagnostics.configure(serverURL: url)
        UserDefaults.standard.set(url.absoluteString, forKey: "bellbot.serverURL")
        publishShareCredentials()
        phase = .checking
        await bootstrap()
    }

    func changeServer() async {
        await signOut()
        preparingTask?.cancel(); serverPreparing = false
        loginProbe = nil; serverLogin = nil; homeProbe = nil
        UserDefaults.standard.removeObject(forKey: "bellbot.serverURL")
        serverURL = nil
        api.baseURL = nil
        api.diagnostics.configure(serverURL: nil)
        bots = []
        pendingBotDeletionIDs.removeAll()
        rooms = []
        owner = nil
        setup = nil
        setupAuthNeedsRefresh = false
        setupAuthRevision += 1
        setupReadSequence += 1
        setupAuthUpdating = false
        featureSettings = []
        harnessList = nil
        backgroundAgent = nil
        backgroundAgentNotice = nil
        terminals = TerminalDirectory()
        terminalChecks = [:]
        authMode = "local"
        phase = .setup
    }

    func bootstrap() async {
        guard serverURL != nil else { phase = .setup; return }
        bootstrapping = true
        defer { bootstrapping = false }
        await syncCookies()
        do {
            homeProbe = try await probeHome()
            let session: SessionResponse = try await api.get("/api/session")
            authMode = session.authMode
            loginProbe = session.login
            sessionID = session.sessionId ?? homeProbe?.session?.id
            serverPreparing = false
            preparingDelay = 1
            guard session.authenticated else {
                // ログイン契約のある本体: 確定した未認証だけがトークンを捨て、サーバーに入る画面へ進む。
                if session.login?.capability == true || homeProbe != nil { showServerLogin(); return }
                throw BellAPIError.unauthorized
            }
            // 持ち主が決まっていないホームサーバーは、コンソールのコードが最初の持ち主になる。
            if let probe = homeProbe, !probe.bound, api.sessionToken == nil { showServerLogin(); return }
            try await loadInitialState(origin: .bootstrap)
            failureDelay = 1
        } catch let error where BellAPIError.isAuthenticationError(error) {
            requireLogin(for: error)
        } catch BellAPIError.httpStatus(503, let code, _) where code == "SESSION_STORE_UNAVAILABLE" {
            retryBootstrapSoon()
        } catch {
            phase = .failure(error.localizedDescription)
            api.diagnostics.report(error, path: "/api/session", method: "GET", observation: .startup)
            // 一時的な失敗（時間切れを含む）は、理由を見せたまま上限付きの待ちで読み直し続ける。キャンセル（接続先の変更）では続けない。
            if !Task.isCancelled { retryBootstrapSoon(preparing: false) }
        }
    }

    /// 「もう一度試す」：待っている次の自動試行を今実行する（並列に増やさない）。
    func retryBootstrapNow() async {
        preparingTask?.cancel()
        await bootstrap()
    }

    /// 404（ホームの契約が無い旧本体）と、JSONでない応答だけが「ホームではない」。接続の失敗などは呼び出し元の失敗として返す。
    private func probeHome() async throws -> HomeProbe? {
        do {
            let probe: HomeProbe = try await api.get("/api/home/session")
            return probe.capability == HomeProbe.capabilityName ? probe : nil
        } catch BellAPIError.httpStatus(404, _, _) { return nil }
        catch is DecodingError { return nil }
    }

    func completeWebLogin() async {
        guard !checkingLogin else { return }
        checkingLogin = true
        defer { checkingLogin = false }
        let cookies = await webDataStore.httpCookieStore.allCookies()
        guard cookies.contains(where: { $0.name == "CF_Authorization" && !$0.isExpired && cookieBelongsToServer($0) }) else { return }
        await syncCookies(cookies)
        do {
            let session: SessionResponse = try await api.get("/api/session")
            guard session.authenticated else { return }
            authMode = session.authMode
            try await loadInitialState(origin: .webLogin)
        } catch let error where BellAPIError.isAuthenticationError(error) {
            return
        } catch {
            phase = .failure(error.localizedDescription)
            api.diagnostics.report(error, path: "/api/session", method: "GET", observation: .startup)
        }
    }

    private func loadInitialState(origin: MemberListReadOrigin) async throws {
        try await refreshSettings()
        setup = try await api.get("/api/setup")
        guard setup?.phase == "ready" else { phase = .onboarding; return }
        try await enterConversations(openGuide: setup?.complete == false, origin: origin)
    }

    /// A 404 of an older server, a failure or an unreadable body is not shown: the pickers use today's lists.
    func refreshHarnessList() async {
        let server = api.baseURL, token = api.sessionToken
        let list: HarnessList? = try? await api.get("/api/harnesses")
        guard server == api.baseURL, token == api.sessionToken else { return }
        if harnessList != list { harnessList = list }
    }

    func refreshSettings() async throws {
        let response: FeatureSettingsResponse = try await api.get("/api/settings")
        if featureSettings != response.settings { featureSettings = response.settings }
        if backgroundAgent != response.backgroundAgent { backgroundAgent = response.backgroundAgent }
        if backgroundAgentNotice != response.backgroundAgentNotice { backgroundAgentNotice = response.backgroundAgentNotice }
    }

    func refreshAIControl() async {
        if aiControlUpdating {
            aiStop.take("NEWS")
            return
        }
        await readAIControl()
    }

    func setAIControlPaused(_ paused: Bool) async {
        guard !aiControlUpdating, let aiControl, aiControl.paused != paused else { return }
        let epoch = aiControlEpoch
        aiControlReadSequence += 1
        aiStop.take("CHANGE")
        aiControlError = nil
        do {
            let response: AIControlResponse = try await api.patch("/api/ai-control", body: AIControlUpdate(paused: paused))
            guard epoch == aiControlEpoch else { return }
            self.aiControl = response.control
        } catch let error where BellAPIError.isAuthenticationError(error) {
            guard epoch == aiControlEpoch else { return }
            requireLogin(for: error)
            return
        } catch {
            guard epoch == aiControlEpoch else { return }
            api.diagnostics.report(error, path: "/api/ai-control", method: "PATCH", observation: .write)
            // PATCHを再送しない。通信断や5xx後もGETの現在値だけを表示する。
            await readAIControl()
            if self.aiControl != nil {
                switch error {
                case BellAPIError.httpStatus(503, _, _):
                    aiControlError = String(localized: "変更を保存できませんでした。現在の状態を表示しています。")
                case BellAPIError.httpStatus(502, _, _):
                    if self.aiControl?.state != .stopped {
                        aiControlError = String(localized: "停止操作の結果を確認できませんでした。現在の状態を表示しています。")
                    }
                default:
                    aiControlError = String(localized: "通信後の現在の状態を読み直しました。")
                }
            }
        }
        guard epoch == aiControlEpoch else { return }
        if aiStop.take("REREAD") { await readAIControl() }
        aiStop.take("DONE")
    }

    private func readAIControl() async {
        #if DEBUG
        if let previewAIControl { aiControl = previewAIControl; return }
        #endif
        let epoch = aiControlEpoch
        aiControlReadSequence += 1
        let sequence = aiControlReadSequence
        aiStop.take("READ")
        do {
            let response: AIControlResponse = try await api.get("/api/ai-control")
            guard epoch == aiControlEpoch, sequence == aiControlReadSequence else { return }
            if aiControl != response.control { aiControl = response.control }
            if aiControlError != nil { aiControlError = nil }
        } catch let error where BellAPIError.isAuthenticationError(error) {
            guard epoch == aiControlEpoch, sequence == aiControlReadSequence else { return }
            if aiControl != nil { aiControl = nil }
            requireLogin(for: error)
            return
        } catch {
            guard epoch == aiControlEpoch, sequence == aiControlReadSequence else { return }
            if aiControl != nil { aiControl = nil }
            aiControlError = String(localized: "全体停止の状態を確認できませんでした。接続を確認して再読み込みしてください。")
            api.diagnostics.report(error, path: "/api/ai-control", method: "GET", observation: .read(error, retainedData: false))
        }
        aiStop.take("READ_ENDED")
    }

    #if DEBUG
    private var previewAIControl: AIControl?

    /// `-bellbot-preview-settings`: realistic settings data for screenshots, no server.
    func prepareSettingsPreview() throws {
        serverURL = URL(string: "https://bellteam.example.com")
        authMode = "cloudflare"
        owner = Owner(name: "クオ", profile: "BellTeamの設計者。AIチームと一緒にプロダクトを作っています。", avatar: "",
                      xUrl: "https://x.com/kitepon", githubUrl: "https://github.com/kitepon", links: [])
        featureSettings = try JSONDecoder().decode([FeatureSetting].self, from: Data(#"""
        [{"id":"notifications","title":"通知","enabled":true,"status":"enabled","fields":[],"error":null},
         {"id":"calendar","title":"カレンダー","enabled":false,"status":"disabled","fields":[],"error":null}]
        """#.utf8))
        backgroundAgent = try JSONDecoder().decode(BackgroundAgentRecord.self, from: Data(
            #"{"revision":"r1","selection":{"harness":"codex","model":"gpt-5","reasoningEffort":"low"}}"#.utf8))
        previewAIControl = try JSONDecoder().decode(AIControl.self, from: Data(
            #"{"paused":false,"state":"enabled","updatedAt":null,"unconfirmedBotIds":[],"commandsConfirmed":true,"error":null}"#.utf8))
        aiControl = previewAIControl
        selectedTab = 2
    }
    #endif

    private func resetAIControl() {
        aiControlEpoch += 1
        aiControlReadSequence += 1
        aiControl = nil
        aiStop.take("RESET")
        aiControlError = nil
    }

    func refreshSetup(explicit: Bool = false) async throws {
        if setupAuthUpdating || (setupAuthNeedsRefresh && !explicit) { return }
        let revision = setupAuthRevision
        setupReadSequence += 1
        let sequence = setupReadSequence
        let next: SetupResponse
        do { next = try await api.get("/api/setup") }
        catch {
            if sequence != setupReadSequence || revision != setupAuthRevision
                || (setupAuthNeedsRefresh && !explicit) { return }
            throw error
        }
        guard !setupAuthUpdating, revision == setupAuthRevision, sequence == setupReadSequence,
              (!setupAuthNeedsRefresh || explicit) else { return }
        setup = next
        if explicit { setupAuthNeedsRefresh = false }
    }

    func chooseHarness(_ harness: String) async throws {
        setupAuthRevision += 1
        setupAuthUpdating = true
        defer { setupAuthUpdating = false; setupAuthRevision += 1 }
        setup = try await api.post("/api/setup/harness", body: HarnessSelection(harness: harness))
    }

    /// opencode first setup: the trial's sign-in starts only after the user agreed to `startTerms`.
    func startSetupAuthAfterTerms() async throws {
        setupAuthRevision += 1
        setupAuthUpdating = true
        defer { setupAuthUpdating = false; setupAuthRevision += 1 }
        setup = try await api.post("/api/setup/auth/start", body: ["terms_shown": true])
    }

    /// opencode first setup: the Gemini API key instead of the trial. The setup snapshot is read after the save.
    func saveSetupOpenCodeKey(_ key: String) async throws {
        _ = try await api.updateSetting(id: "openCodeCredit", body: FeatureSettingUpdate(enabled: true, values: ["apiKey": key]))
        try await refreshSetup(explicit: true)
    }

    /// a451: install the chosen AI (the same press updates it). The snapshot answers busy, then the login once it is there.
    func installSetupHarness() async throws {
        setupAuthRevision += 1
        setupAuthUpdating = true
        defer { setupAuthUpdating = false; setupAuthRevision += 1 }
        setup = try await api.post("/api/setup/install", body: SetupEmptyBody())
    }

    func submitAuthResponse(_ response: AuthenticationReply.Response, for ui: AuthenticationUI) async throws {
        guard !setupAuthNeedsRefresh, setup?.auth?.authUi == ui, let reply = ui.reply(response) else {
            throw BellAPIError.server(String(localized: "認証画面が更新されました。状態を確認してから操作してください。"))
        }
        setupAuthRevision += 1
        setupAuthUpdating = true
        defer { setupAuthUpdating = false; setupAuthRevision += 1 }
        do { setup = try await api.submitAuthenticationInput(reply) }
        catch { setupAuthNeedsRefresh = true; throw error }
    }

    /// Live screen input of the first login (not part of the busy/refresh gate of the stage form; the answer is the fresh setup).
    func submitTerminalInput(text: String?, submit: Bool?, key: String?) async throws {
        guard let sessionId = setup?.auth?.sessionId else { throw BellAPIError.server(String(localized: "認証画面が更新されました。状態を確認してから操作してください。")) }
        setupAuthRevision += 1
        defer { setupAuthRevision += 1 }
        do { setup = try await api.submitAuthenticationInput(AuthenticationTerminalInput(sessionId: sessionId, text: text, submit: submit, key: key)) }
        catch { setupAuthNeedsRefresh = true; throw error }
    }

    func startGuide() async throws {
        setupAuthRevision += 1
        setupAuthUpdating = true
        defer { setupAuthUpdating = false; setupAuthRevision += 1 }
        setup = try await api.post("/api/setup/start", body: SetupEmptyBody())
        guard setup?.phase == "ready" else { throw BellAPIError.server(String(localized: "公式認証を完了してから、もう一度確認してください。")) }
        try await enterConversations(openGuide: true, origin: .guideCompletion)
    }

    private func enterConversations(openGuide: Bool, origin: MemberListReadOrigin) async throws {
        // /api/rooms reads every room's history and took 34-50 s on production (2026-12-06), so the first screen does not wait for it.
        try await refresh(origin: origin, includeRooms: false)
        phase = .ready
        Task { await loadRoomsAfterStart() }
        if openGuide, let guide = setup?.guideBotId { selectedTab = 0; chatPath = [.bot(guide)] }
        // A start that finishes in the background must not leave a stream to be suspended; the next .active starts it.
        if scenePhase != .background { startEvents() }
        await billing.connect()
        // The first scene activation came before the app was ready and read nothing; read the device's own purchase now (cold launch, e.g. after an update).
        await billing.refreshAccess()
        await checkParentStillApproves()
        await openPendingNotification()
        await openPendingUpdateNotification()
        if notificationsEnabled, scenePhase != .background {
            await activateNotifications()
        }
    }

    func authorizeAIUse(target: ChatTarget) async throws {
        let botID: String? = if case .bot(let id) = target { id } else { nil }
        if botID == setup?.guideBotId, botID != nil { try await refreshSetup() }
        let initialGuide = AppAccess.isInitialGuide(botID: botID, guideBotID: setup?.guideBotId, setupComplete: setup?.complete ?? true)
        try await billing.requirePaidAccess(initialGuide: initialGuide)
    }

    func restartConversation(target: ChatTarget) async throws {
        try await authorizeAIUse(target: target)
        // The server answers only after the new seat is up (a remote seat takes tens of seconds), so this one request waits longer than the 60 s default.
        // 200 {restarted, session} and an older body's 202 {restarting} are both success.
        let _: APIAcknowledgement = try await api.post(target.path + "/restart", body: EmptyBody(), timeout: 180)
    }

    func activateNotifications() async {
        await BellNotifications.shared.activate(api: api)
    }

    func refresh(origin: MemberListReadOrigin = .unspecified, includeRooms: Bool = true) async throws {
        let call = MemberListReadCallContext.capture(origin, diagnostics: api.diagnostics)
        async let botResult: BotsResponse = api.get("/api/bots?avatar=omit&profile=omit", callerContext: call.log, conditional: true)
        async let roomResult: RoomsResponse = includeRooms ? api.get("/api/rooms?avatar=omit", conditional: true) : RoomsResponse(rooms: [])
        async let ownerResult: OwnerResponse = api.get("/api/owner?avatar=omit")
        let (bots, rooms, owner) = try await (botResult, roomResult, ownerResult)
        async let resolvedBots = withResolvedBotAvatars(bots.bots)
        async let resolvedRooms = withResolvedRoomAvatars(rooms.rooms)
        async let resolvedOwner = withResolvedOwnerAvatar(owner.owner)
        let (botList, roomList, ownerValue) = try await (resolvedBots, resolvedRooms, resolvedOwner)
        try Task.checkCancellation()
        applyFetchedBots(botList)
        if includeRooms {
            if self.rooms != roomList { self.rooms = roomList }
            panelCache.prune(keeping: Set(botList.map(\.id) + roomList.map(\.id)))
        }
        if self.owner != ownerValue { self.owner = ownerValue }
        await storeBotAvatarsIfChanged(botList)
    }

    /// The room list after the first screen is up. A failed read is reported and retried with a capped wait until it works or the app leaves the ready state.
    private func loadRoomsAfterStart() async {
        var wait = 2.0
        while case .ready = phase {
            do {
                let fetched: RoomsResponse = try await api.get("/api/rooms?avatar=omit", conditional: true)
                let list = try await withResolvedRoomAvatars(fetched.rooms)
                try Task.checkCancellation()
                if rooms != list { rooms = list }
                return
            } catch is CancellationError {
                return
            } catch {
                api.diagnostics.report(error, path: "/api/rooms", method: "GET",
                                       observation: .read(error, retainedData: !bots.isEmpty, automaticRetry: true))
                try? await Task.sleep(for: .seconds(wait))
                wait = min(wait * 2, 60)
            }
        }
    }

    private func withResolvedBotAvatars(_ fetched: [Bot]) async throws -> [Bot] {
        var bots = fetched
        let oldBots = Dictionary(uniqueKeysWithValues: self.bots.map { ($0.id, $0) })
        let requests = bots.map { bot in
            AvatarRequest(inline: bot.avatar, version: bot.avatarVersion,
                previous: oldBots[bot.id]?.avatar, previousVersion: oldBots[bot.id]?.avatarVersion,
                path: "/api/bots/\(bot.id)/avatar", botID: bot.id)
        }
        let avatars = try await resolveAvatars(requests)
        for index in bots.indices { bots[index].avatar = avatars[index] }
        return bots
    }

    private func withResolvedRoomAvatars(_ fetched: [Room]) async throws -> [Room] {
        var rooms = fetched
        let oldRooms = Dictionary(uniqueKeysWithValues: self.rooms.map { ($0.id, $0) })
        let requests = rooms.map { room in
            AvatarRequest(inline: room.avatar, version: room.avatarVersion,
                previous: oldRooms[room.id]?.avatar, previousVersion: oldRooms[room.id]?.avatarVersion,
                path: "/api/rooms/\(room.id)/avatar", botID: nil)
        }
        let avatars = try await resolveAvatars(requests)
        for index in rooms.indices { rooms[index].avatar = avatars[index] }
        return rooms
    }

    /// Saves only the language. After any error the stored value is read again, so the screen never shows an unsaved choice.
    func chooseOwnerLanguage(_ id: String) async -> Error? {
        do {
            let saved: OwnerResponse = try await api.patch("/api/owner", body: ["language": id])
            owner?.language = saved.owner.language
            return nil
        } catch let error where BellAPIError.isAuthenticationError(error) {
            requireLogin(for: error); return nil
        } catch {
            api.diagnostics.report(error, path: "/api/owner", method: nil, observation: .write)
            if let read: OwnerResponse = try? await api.get("/api/owner?avatar=omit") { owner?.language = read.owner.language }
            return error
        }
    }

    private func withResolvedOwnerAvatar(_ fetched: Owner) async throws -> Owner {
        var owner = fetched
        let request = AvatarRequest(inline: owner.avatar, version: owner.avatarVersion,
            previous: self.owner?.avatar, previousVersion: self.owner?.avatarVersion,
            path: "/api/owner/avatar", botID: nil)
        owner.avatar = try await avatar(request)
        return owner
    }

    private func storeBotAvatarsIfChanged(_ bots: [Bot]) async {
        if let server = serverURL?.absoluteString {
            let entries = bots.map { AvatarCacheEntry(id: $0.id, dataURL: $0.avatar, version: $0.avatarVersion) }
                .sorted { $0.id < $1.id }
            if server != savedAvatarCacheServer || entries != savedAvatarCacheEntries {
                do {
                    try await BotAvatarCacheAccess.shared.storeVersioned(
                        entries.map { (id: $0.id, dataURL: $0.dataURL, version: $0.version) }, server: server)
                    savedAvatarCacheServer = server
                    savedAvatarCacheEntries = entries
                } catch {
                    Logger(subsystem: "app.bellteam.bellbot", category: "notifications")
                        .error("通知アバターの保存に失敗: \(error.localizedDescription, privacy: .private)")
                    api.diagnostics.reportPush(error, stage: "avatar_cache", observation: .avatarCache)
                }
            }
        }
    }

    private func resolveAvatars(_ requests: [AvatarRequest]) async throws -> [String] {
        try await withThrowingTaskGroup(of: (Int, String).self) { group in
            var resolved = Array(repeating: "", count: requests.count)
            for (index, request) in requests.enumerated() {
                if let immediate = immediateAvatar(request) {
                    resolved[index] = immediate
                } else {
                    group.addTask { [self] in (index, try await avatar(request)) }
                }
            }
            for try await (index, value) in group { resolved[index] = value }
            return resolved
        }
    }

    private func immediateAvatar(_ request: AvatarRequest) -> String? {
        // 版を持たない既存の応答は、これまでの画像本体をそのまま使う。
        guard let version = request.version else { return request.inline }
        if version.isEmpty { return "" }
        if !request.inline.isEmpty { return request.inline }
        if version == request.previousVersion, let previous = request.previous { return previous }
        return nil
    }

    private func avatar(_ request: AvatarRequest) async throws -> String {
        if let immediate = immediateAvatar(request) { return immediate }
        guard let version = request.version else { return request.inline }
        if let botID = request.botID, let server = serverURL?.absoluteString,
           let cached = try await BotAvatarCacheAccess.shared.dataURL(botID: botID, server: server, version: version) { return cached }
        return try await api.avatar(request.path + "?v=" + version)
    }

    func requestRefreshFromEvent() {
        requestRefreshFromEvent(resources: [.all])
    }

    static let eventRefreshInterval = Duration.seconds(1)

    private func requestRefreshFromEvent(resources: Set<EventResource>) {
        // 裏に回った後に届いた知らせでは読まない（OSに止められて時間切れになる）。前面へ戻った時の再取得が全部読み直す。
        guard scenePhase != .background else { return }
        eventRefreshResources.formUnion(resources)
        guard eventRefreshTask == nil else { return }
        eventRefreshTask = Task { [weak self] in
            guard let self else { return }
            defer { if !Task.isCancelled { eventRefreshTask = nil } }
            while !eventRefreshResources.isEmpty && !Task.isCancelled {
                let resources = eventRefreshResources
                eventRefreshResources.removeAll()
                if resources.contains(.all) { await refreshFromView(origin: .sseAll, refreshSubscription: false) }
                else { await refreshResourcesFromEvent(resources) }
                // Events that arrived during the read are folded into one next read, at most once per interval.
                if !eventRefreshResources.isEmpty { try? await Task.sleep(for: Self.eventRefreshInterval) }
            }
        }
    }

    func applySavedRoom(_ saved: Room) {
        let previous = rooms.first { $0.id == saved.id }
        let room = Room(id: saved.id, name: saved.name, purpose: saved.purpose,
                        memberIds: saved.memberIds,
                        avatar: saved.avatar, recent: previous?.recent, defaultBotId: saved.defaultBotId, summary: previous?.summary,
                        // A single-room answer carries no running state: keep what the list read.
                        pinned: saved.pinned, pinnedAt: saved.pinnedAt, online: previous?.online, working: previous?.working)
        rooms = (rooms.filter { $0.id != saved.id } + [room]).sorted { $0.id < $1.id }
    }

    /// a480: pin or unpin a member (PATCH {pinned}, idempotent), then re-read the list so every screen takes the server's order.
    func setPinned(_ bot: Bot, _ pinned: Bool) async {
        let path = "/api/bots/\(bot.id)"
        do {
            let _: APIAcknowledgement = try await api.patch(path, body: ["pinned": pinned])
            await refreshFromView(origin: .memberSave, refreshSubscription: false)
        } catch let error where BellAPIError.isAuthenticationError(error) {
            requireLogin(for: error)
        } catch {
            pinError = String(localized: "\(bot.displayName)のピン留めを変えられませんでした。\(BellAPIError.operationFailureMessage(error))")
            api.diagnostics.report(error, path: path, method: "PATCH", observation: .write)
        }
    }

    /// Pin or unpin a room. Only the pin fields of the answer are taken: re-reading the room list is slow, and one room's answer has no running state.
    func setPinned(_ room: Room, _ pinned: Bool) async {
        let path = "/api/rooms/\(room.id)"
        do {
            let response: RoomResponse = try await api.patch(path, body: ["pinned": pinned])
            guard let index = rooms.firstIndex(where: { $0.id == room.id }) else { return }
            rooms[index].pinned = response.room.pinned
            rooms[index].pinnedAt = response.room.pinnedAt
        } catch let error where BellAPIError.isAuthenticationError(error) {
            requireLogin(for: error)
        } catch {
            pinError = String(localized: "\(room.name)のピン留めを変えられませんでした。\(BellAPIError.operationFailureMessage(error))")
            api.diagnostics.report(error, path: path, method: "PATCH", observation: .write)
        }
    }

    // DELETEの202は受付だけ。成功した一覧読取で消失を確認してから画面を片付ける。
    func requestBotDeletion(_ id: String) async throws {
        try await api.delete("/api/bots/\(id)")
        if bots.contains(where: { $0.id == id }) { pendingBotDeletionIDs.insert(id) }
    }

    func confirmBotDeletion(_ id: String) async throws -> Bool {
        try await refresh(origin: .deletionConfirmation)
        refreshFailure.clear()
        updateConnectionError()
        return !bots.contains(where: { $0.id == id })
    }

    /// Reads one member's profile texts and puts them on its row. The list does not carry them.
    func loadProfile(_ id: String) async throws {
        struct Response: Decodable { let bot: BotProfileTexts }
        let (server, token) = (api.baseURL, api.sessionToken)
        let response: Response = try await api.get("/api/bots/\(id)?avatar=omit")
        // An answer belongs only to the connection that asked for it.
        guard server == api.baseURL, token == api.sessionToken, let index = bots.firstIndex(where: { $0.id == id }) else { return }
        let loaded = bots[index].with(response.bot)
        if bots[index] != loaded { bots[index] = loaded }
    }

    func applyFetchedBots(_ list: [Bot]) {
        let held = Dictionary(bots.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let fetched = list.map { $0.keepingTexts(of: held[$0.id]) }
        let currentIDs = Set(fetched.map(\.id))
        let removedIDs = Set(bots.map(\.id)).subtracting(currentIDs)
        if bots != fetched { bots = fetched }
        // An unchanged list writes nothing: a write to a published field, also of the same value, rebuilds every screen that reads the store.
        let pending = pendingBotDeletionIDs.intersection(currentIDs)
        if pending != pendingBotDeletionIDs { pendingBotDeletionIDs = pending }
        if !removedIDs.isEmpty {
            chatPath.removeAll { target in
                if case .bot(let id) = target { return removedIDs.contains(id) }
                return false
            }
        }
        for id in removedIDs {
            removeDraft(for: .bot(id))
            botEditorDrafts.removeValue(forKey: id)
            profileImageDrafts.removeValue(forKey: id)
        }
    }

    func deleteRoom(_ id: String) async throws {
        try await api.delete("/api/rooms/\(id)")
        applyDeletedRoom(id)
    }

    func applyDeletedRoom(_ id: String) {
        rooms.removeAll { $0.id == id }
        chatPath.removeAll { $0 == .room(id) }
        removeDraft(for: .room(id))
    }

    func refreshFromView(origin: MemberListReadOrigin = .unspecified,
                         refreshSubscription: Bool = true) async {
        do {
            try await refresh(origin: origin)
            refreshFailure.clear()
            updateConnectionError()
            if refreshSubscription { await billing.refreshFromServer() }
        }
        catch is CancellationError { return }
        catch let error as URLError where error.code == .cancelled { return }
        // 裏に回って止められている間に切れた読み取りは失敗表示にしない。前面へ戻った時の再取得が読み直す。
        catch where BellDiagnostics.isSuspendedTimeout(error) { return }
        catch let error where BellAPIError.isAuthenticationError(error) { requireLogin(for: error) }
        catch {
            refreshFailure.fullRefreshFailed(error.localizedDescription)
            updateConnectionError()
            reportListReadFailure(error)
        }
    }

    private func reportListReadFailure(_ error: Error) {
        let automaticRetry = retryRefreshWhileFailed()
        api.diagnostics.report(error, path: "/api/bots", method: "GET",
                               observation: .read(error, retainedData: !bots.isEmpty || !rooms.isEmpty,
                                                  automaticRetry: automaticRetry))
    }

    /// A failed list read is re-read after 1, 2, 4 … 30 s until it works (no attempt limit), so the red line never waits for the next event.
    /// Success clears `refreshFailure`; leaving the ready state ends the loop. A running loop is never doubled.
    private func retryRefreshWhileFailed() -> Bool {
        guard case .ready = phase else { return false }
        if refreshRetryTask != nil { return true }
        refreshRetryTask = Task { [weak self] in
            var wait = 1.0
            while let self, !Task.isCancelled, refreshFailure.message != nil, case .ready = phase {
                try? await Task.sleep(for: .seconds(wait))
                wait = min(wait * 2, 30)
                if Task.isCancelled || scenePhase == .background { continue }
                await refreshFromView(origin: .unspecified, refreshSubscription: false)
            }
            self?.refreshRetryTask = nil
        }
        return true
    }

    /// Runs `read` until it reports done: after each failure it waits 1, 2, 4 … 30 s, with no attempt limit. Cancellation ends it.
    static func readUntilDone(_ read: () async -> Bool) async {
        var wait = 1.0
        while !(await read()) {
            try? await Task.sleep(for: .seconds(wait))
            if Task.isCancelled { return }
            wait = min(wait * 2, 30)
        }
    }

    private func getForEvent<T: Decodable>(_ needed: Bool, path: String,
                                           callerContext: String? = nil, conditional: Bool = false) async throws -> T? {
        guard needed else { return nil }
        return try await api.get(path, callerContext: callerContext, conditional: conditional)
    }

    private func refreshResourcesFromEvent(_ resources: Set<EventResource>) async {
        do {
            let call = MemberListReadCallContext.capture(.sseResources, diagnostics: api.diagnostics)
            async let bots: BotsResponse? = getForEvent(resources.contains(.bots), path: "/api/bots?avatar=omit&profile=omit",
                                                         callerContext: call.log, conditional: true)
            async let rooms: RoomsResponse? = getForEvent(resources.contains(.rooms), path: "/api/rooms?avatar=omit", conditional: true)
            async let owner: OwnerResponse? = getForEvent(resources.contains(.owner), path: "/api/owner?avatar=omit")
            let (botResponse, roomResponse, ownerResponse) = try await (bots, rooms, owner)
            var botList: [Bot]?
            var roomList: [Room]?
            var ownerValue: Owner?
            if let botResponse { botList = try await withResolvedBotAvatars(botResponse.bots) }
            if let roomResponse { roomList = try await withResolvedRoomAvatars(roomResponse.rooms) }
            if let ownerResponse { ownerValue = try await withResolvedOwnerAvatar(ownerResponse.owner) }
            try Task.checkCancellation()
            if let botList {
                applyFetchedBots(botList)
                await storeBotAvatarsIfChanged(botList)
            }
            if let roomList, self.rooms != roomList { self.rooms = roomList }
            if let ownerValue, self.owner != ownerValue { self.owner = ownerValue }
            refreshFailure.eventRefreshSucceeded(resources: resources)
            updateConnectionError()
        } catch is CancellationError { return }
        catch let error as URLError where error.code == .cancelled { return }
        catch where BellDiagnostics.isSuspendedTimeout(error) { return }
        catch let error where BellAPIError.isAuthenticationError(error) { requireLogin(for: error) }
        catch {
            refreshFailure.eventRefreshFailed(error.localizedDescription, resources: resources)
            updateConnectionError()
            reportListReadFailure(error)
        }
    }

    private func updateConnectionError() {
        let next = eventsError ?? refreshFailure.message ?? notificationError
        if connectionError != next { connectionError = next }
    }

    func sceneChanged(to next: ScenePhase) {
        scenePhase = next
        api.diagnostics.updateAppState(String(describing: next))
        #if DEBUG
        Logger(subsystem: "app.bellteam.bellbot", category: "network")
            .debug("画面状態=\(String(describing: next), privacy: .public)")
        #endif
        if next == .active, case .ready = phase {
            // inactive -> active without a background: keep the events leg and what is loaded, but drop pooled connections that may have died meanwhile.
            if eventsTask != nil {
                Task { [api] in await api.resetConnections() }
                return
            }
            foregroundTask?.cancel()
            foregroundTask = Task { [weak self] in
                guard let self else { return }
                await api.resetConnections()
                guard !Task.isCancelled, scenePhase == .active, case .ready = phase else { return }
                // Events first; their `ready` reads the lists once. The other checks run beside it (lifecycle-and-platform.md).
                let connected = eventConnectionRevision
                startEvents()
                await withTaskGroup(of: Void.self) { group in
                    group.addTask { await self.refreshAIControl() }
                    group.addTask { _ = await self.billing.refreshFromServer() }
                    group.addTask { await self.refreshAccessThenNotifications() }
                    group.addTask { await self.readListsIfEventsStayDown(since: connected) }
                }
            }
        } else if next == .background {
            foregroundTask?.cancel()
            foregroundTask = nil
            stopEvents()
        }
    }

    private static let eventsFailureReportThreshold = 5

    /// The failure run a disconnect belongs to: one that ends a connection held over 30 s starts a new run (state-and-sync.md), so it never adds to the earlier failures.
    static func eventsFailures(afterDisconnectWith previous: Int, connectedFor seconds: TimeInterval) -> Int {
        (seconds > 30 ? 0 : previous) + 1
    }

    private func refreshAccessThenNotifications() async {
        await refreshAccessThenApproval()
        if Task.isCancelled { return }
        // A removed child keeps no event stream and registers no notifications.
        if localAccount.removedByParent { stopEvents() }
        else if scenePhase == .active, case .ready = phase, notificationsEnabled { await activateNotifications() }
    }

    private func refreshAccessThenApproval() async {
        await billing.refreshAccess()
        if Task.isCancelled { return }
        await checkParentStillApproves()
    }

    static let foregroundEventsGrace = Duration.seconds(2)

    /// The direct list read is the spare for a foreground whose events do not connect.
    private func readListsIfEventsStayDown(since revision: Int) async {
        try? await Task.sleep(for: Self.foregroundEventsGrace)
        if !Task.isCancelled, eventConnectionRevision == revision { requestRefreshFromEvent() }
    }

    /// A removed child lands on the first screen at once, as on the other OSes. Only a parent-approved device asks; a failure changes nothing and the next AI use asks again.
    private func checkParentStillApproves() async {
        try? await localAccount.checkApproval(using: api)
    }

    func startEvents() {
        stopEvents()
        eventsTask = Task { [weak self] in
            guard let self else { return }
            var reconnectDelay: UInt64 = 1_000_000_000
            var failures = 0
            while !Task.isCancelled {
                let connectedAt = Date()
                let requestStarted = DispatchTime.now().uptimeNanoseconds
                do {
                    try await api.events { [weak self] event in
                        guard let self else { return }
                        self.eventsError = nil
                        self.updateConnectionError()
                        switch event.type {
                        case "ready":
                            if self.usesServerSessions { await self.serverSessions.refresh() }
                            self.eventRevision += 1
                            self.eventConnectionRevision += 1
                            self.panelCache.removeOffscreen()
                            Task { await self.refreshHarnessList() }
                            self.requestRefreshFromEvent()
                            // Their events are lost while the stream is down.
                            self.requestSideRefresh([.updates, .seatApprovals, .settings, .setup, .aiControl])
                            self.jobTitleChanges.send()
                        case "login.requested", "session.created", "session.ended": await self.serverSessions.refresh()
                        case "updates": self.requestSideRefresh([.updates])
                        case "settings": self.requestSideRefresh([.settings])
                        case "setup": self.requestSideRefresh([.setup])
                        case "ai-control": self.requestSideRefresh([.aiControl])
                        case "bots": self.requestRefreshFromEvent()
                        case "browser_session_opened": self.browserSessionOpened = event.browserOpened
                        case "messages":
                            switch event.scope {
                            case .all:
                                self.eventRevision += 1
                                self.requestRefreshFromEvent()
                                self.jobTitleChanges.send()
                            case .targeted(let topics, let botIDs, let roomIDs):
                                if self.refreshFailure.message != nil {
                                    self.eventRevision += 1
                                    self.requestRefreshFromEvent()
                                } else {
                                    try await self.applyTargetedEvent(topics: topics, botIDs: botIDs, roomIDs: roomIDs)
                                }
                            }
                        default:
                            self.eventRevision += 1
                            self.requestRefreshFromEvent()
                        }
                    }
                    if Task.isCancelled { return }
                    eventsError = String(localized: "更新の接続が切れました。再接続しています。")
                    updateConnectionError()
                } catch let error where BellAPIError.isAuthenticationError(error) {
                    if !Task.isCancelled { requireLogin(for: error) }
                    return
                } catch BellAPIError.httpStatus(let status, let code, let trace) where status == 429 || status >= 500 {
                    if Task.isCancelled { return }
                    eventsError = String(localized: "更新へ接続できません。再接続しています。")
                    updateConnectionError()
                    // Only this code is passed on: it is what holds the report back during a server swap.
                    api.diagnostics.report(BellAPIError.httpStatus(status, code == "GATEWAY_UPSTREAM_UNAVAILABLE" ? code : nil, trace), path: "/api/events", method: "GET", observation: .reconnecting)
                } catch let error as URLError {
                    if Task.isCancelled { return }
                    // 切断1回は想定内。連続して失敗が続く時だけ、その連続を1件として報告する。
                    failures = Self.eventsFailures(afterDisconnectWith: failures, connectedFor: Date().timeIntervalSince(connectedAt))
                    eventsError = String(localized: "更新へ接続できません。再接続しています。")
                    updateConnectionError()
                    if BellDiagnostics.isServerNotThere(error) || failures == Self.eventsFailureReportThreshold { api.diagnostics.report(error, path: "/api/events", method: "GET", observation: .reconnecting, elapsedMilliseconds: BellDiagnostics.elapsedMilliseconds(since: requestStarted)) }
                } catch {
                    if Task.isCancelled { return }
                    // 404・読めない応答でも止めない。理由を出したまま同じ間隔で再接続し、報告は失敗の連続ごとに1件。
                    // 止めるのは取消（サインアウト・接続先変更を含む）と認証拒否だけ（Windows #677と同じ）。
                    failures = Self.eventsFailures(afterDisconnectWith: failures, connectedFor: Date().timeIntervalSince(connectedAt))
                    eventsError = String(localized: "更新を受け取れませんでした（\(BellAPIError.operationFailureMessage(error))）。再接続しています。")
                    updateConnectionError()
                    if failures == 1 { api.diagnostics.report(error, path: "/api/events", method: "GET", observation: .read(error, retainedData: !bots.isEmpty || !rooms.isEmpty)) }
                }
                if Date().timeIntervalSince(connectedAt) > 30 { reconnectDelay = 1_000_000_000; failures = 0 }
                do { try await Task.sleep(nanoseconds: reconnectDelay) }
                catch { return }
                reconnectDelay = min(reconnectDelay * 2, 30_000_000_000)
            }
        }
    }

    private func applyTargetedEvent(topics: Set<BellEventTopic>, botIDs: Set<String>, roomIDs: Set<String>) async throws {
        if !topics.isDisjoint(with: [.timeline, .queue, .requests, .questions]) {
            for id in botIDs { conversationChanges.send(.bot(id)) }
            for id in roomIDs { conversationChanges.send(.room(id)) }
        }
        if topics.contains(.jobTitles) { jobTitleChanges.send() }
        if topics.contains(.schedules) {
            scheduleChanges.send(Set(botIDs.map(ChatTarget.bot) + roomIDs.map(ChatTarget.room)))
        }
        let side: [(BellEventTopic, SideRefresh)] = [(.settings, .settings), (.setup, .setup), (.aiControl, .aiControl), (.updates, .updates), (.seatApprovals, .seatApprovals)]
        requestSideRefresh(Set(side.filter { topics.contains($0.0) }.map(\.1)))
        var resources: Set<EventResource> = []
        if !topics.isDisjoint(with: [.timeline, .requests, .questions]) {
            if !botIDs.isEmpty { resources.insert(.bots) }
            if !roomIDs.isEmpty { resources.insert(.rooms) }
        }
        if topics.contains(.bots) { resources.insert(.bots) }
        if topics.contains(.rooms) { resources.insert(.rooms) }
        if topics.contains(.owner) { resources.insert(.owner) }
        // 現在の仕事の変化はqueueとして届き、一覧の行と仕事中の印はbotsのcurrentWorkから描く。
        if topics.contains(.queue), !botIDs.isEmpty { resources.insert(.bots) }
        if !resources.isEmpty { requestRefreshFromEvent(resources: resources) }
    }

    func stopEvents() {
        eventsTask?.cancel()
        eventsTask = nil
        eventRefreshTask?.cancel()
        eventRefreshTask = nil
        eventRefreshResources.removeAll()
        sideRefreshTask?.cancel()
        sideRefreshTask = nil
        sideRefreshPending.removeAll()
    }

    /// 通知が続けて届いても、読み直しは実行中の1本と次の1回だけにまとめる。
    func requestSideRefresh(_ kinds: Set<SideRefresh>) {
        guard scenePhase != .background else { return }
        sideRefreshPending.formUnion(kinds)
        guard sideRefreshTask == nil, !sideRefreshPending.isEmpty else { return }
        sideRefreshTask = Task { [weak self] in
            guard let self else { return }
            defer { if !Task.isCancelled { sideRefreshTask = nil } }
            while !sideRefreshPending.isEmpty && !Task.isCancelled {
                let kinds = sideRefreshPending
                sideRefreshPending.removeAll()
                if kinds.contains(.updates) { await updates.refresh() }
                if kinds.contains(.aiControl) { await refreshAIControl() }
                if kinds.contains(.seatApprovals) {
                    do { try await seatApprovals.refresh(api: api) }
                    catch let error where BellAPIError.isAuthenticationError(error) { requireLogin(for: error); return }
                    catch { api.diagnostics.report(error, path: "/api/seat-approvals", method: "GET", observation: .read(error, retainedData: true)) }
                }
                for (kind, path) in [(SideRefresh.settings, "/api/settings"), (.setup, "/api/setup")] where kinds.contains(kind) {
                    do { if kind == .settings { try await refreshSettings() } else { try await refreshSetup() } }
                    catch let error where BellAPIError.isAuthenticationError(error) { requireLogin(for: error); return }
                    catch { api.diagnostics.report(error, path: path, method: "GET", observation: .read(error, retainedData: true)) }
                }
            }
        }
    }

    func requireLogin() {
        panelCache.removeAll()
        foregroundTask?.cancel()
        foregroundTask = nil
        stopEvents()
        harnessList = nil
        resetAIControl()
        refreshFailure.clear()
        eventsError = nil
        notificationError = nil
        updateConnectionError()
        if case .serverLogin = phase { return }
        if api.sessionToken != nil || loginProbe?.enforced == true || homeProbe != nil { showServerLogin(); return }
        phase = authMode == "cloudflare" ? .signIn : .failure(String(localized: "接続先が認証を拒否しました。サーバーの設定を確認してください。"))
    }

    /// 本体が確定した401・未認証を返した。古いトークンは捨てて、サーバーに入る画面を出す。
    private func showServerLogin() {
        api.sessionToken = nil
        sessionID = nil
        publishShareCredentials()
        serverLogin = ServerLoginModel(api: api, home: homeProbe != nil) { [weak self] token, id in
            await self?.completeServerLogin(token: token, sessionId: id)
        }
        phase = .serverLogin
    }

    private func completeServerLogin(token: String, sessionId: String?) async {
        api.sessionToken = token
        sessionID = sessionId
        publishShareCredentials()
        serverLogin = nil
        phase = .checking
        await bootstrap()
    }

    private func retryBootstrapSoon(preparing: Bool = true) {
        if preparing { serverPreparing = true; phase = .checking }
        let delay = preparing ? preparingDelay : failureDelay
        if preparing { preparingDelay = min(preparingDelay * 2, 30) } else { failureDelay = min(failureDelay * 2, 30) }
        preparingTask?.cancel()
        preparingTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            await self?.bootstrap()
        }
    }

    func requireLogin(for error: Error) {
        if case BellAPIError.accessLoginRequired = error { authMode = "cloudflare" }
        openLoginAutomatically = authMode == "cloudflare"
        requireLogin()
    }

    /// 「アカウントを削除」（a485 switch、Tronieの裁定。App Reviewの要件）。
    /// 先に、ライブラリの2つのサインアウト（決裁箱・BellTeam）を終える。どちらかが運営に届かなければ、ここで止めて理由を出し、押し直しで続きから終える（終えた手順はそのまま）。
    /// 両方が通った時だけ、端末の鍵・保存したデータを消して最初の画面へ戻り、「削除しました」を1回だけ出す。消えていないものを「消えた」とは言わない。
    func deleteAccount() async {
        accountDeletionFailure = nil
        if let failure = await AccountDeletion.removePasses([
            .init(part: AccountDeletionWords.partApprovalBox) { try await self.approvals.link.removePass() },
            .init(part: AccountDeletionWords.partBellTeam) { try await self.localAccount.removeLocal() },
        ]) {
            accountDeletionFailure = failure
            return
        }
        await approvals.link.deleteLocalData()
        await changeServer()
        UserDefaults.standard.removeObject(forKey: "bellbot.pushToken")
        accountDeleted = true
    }

    func signOut() async {
        foregroundTask?.cancel()
        foregroundTask = nil
        stopEvents()
        billing.stop()
        await BellNotifications.shared.detach()
        chatReturnTab = nil
        chatPath = []
        for draft in drafts.values { draft.clear() }
        drafts.removeAll()
        botEditorDrafts.removeAll()
        clearConversationPages()
        profileImageDrafts.removeAll()
        pendingBotDeletionIDs.removeAll()
        terminals = TerminalDirectory()
        terminalChecks = [:]
        harnessList = nil
        resetAIControl()
        updates.reset()
        seatApprovals.reset()
        updatePresented = false
        notificationSecret = nil
        pendingNotification = nil
        // 自分のセッションを終える（本体は次の要求で401）。届かなくてもトークンは消す。理由は診断へ。
        if let sessionID, api.sessionToken != nil {
            let path = homeProbe != nil ? "/api/home/sessions/\(sessionID)" : "/api/sessions/\(sessionID)"
            do { try await api.delete(path) }
            catch { api.diagnostics.report(error, path: "/api/sessions", method: "DELETE", observation: .write) }
        }
        api.sessionToken = nil
        self.sessionID = nil
        serverSessions.reset()
        homeSessions.reset()
        for cookie in api.cookieStorage.cookies ?? [] { api.cookieStorage.deleteCookie(cookie) }
        let store = webDataStore.httpCookieStore
        for cookie in await store.allCookies() { await store.deleteCookie(cookie) }
        publishShareCredentials()
        if authMode == "cloudflare" { phase = .signIn } else { phase = .setup }
    }

    /// 1つの会話を開く経路。通知のタップと相関図のメンバーのタップが使う。
    /// returningToを渡すと、その会話から戻った時（chatPathが空になった時）にそのタブへ帰る。
    func openConversation(_ target: ChatTarget, returningTo tab: Int? = nil) {
        chatReturnTab = nil
        selectedTab = 0
        chatPath = [target]
        chatReturnTab = tab
        eventRevision += 1
    }

    /// 会話の右の「AIと操作」から工程表を開く。iPadは工程表の画面へ移る。Macは呼ぶ側が工程表の窓を開く（窓のLatticeHomeViewが受ける）。
    func openLatticeChart(_ id: String) {
        latticeOpenRequest = id
        #if !targetEnvironment(macCatalyst)
        // iPhoneの工程表は「相関図」タブ（4）の切り替え先。iPadは工程表の画面（5）。
        selectedTab = UIDevice.current.userInterfaceIdiom == .phone ? 4 : 5
        #endif
    }

    /// 決裁を開く from a chart's 詳細: the 決裁箱 screen with that decision's 詳細 selected.
    func openApprovals(decision: String? = nil) {
        approvals.openRequest = decision
        if UIDevice.current.userInterfaceIdiom == .phone {
            selectedTab = 0
            approvalsScreenOpen = true
        } else {
            approvalsRequest += 1
        }
    }

    /// 工程表の工程を開く from a 決裁: the chart at that card.
    func openLatticeCard(project: String, card: String?) {
        latticeOpenCard = card
        latticeOpenRequest = project
        if UIDevice.current.userInterfaceIdiom == .phone {
            selectedTab = 4
        } else {
            #if !targetEnvironment(macCatalyst)
            selectedTab = 5
            #endif
        }
    }

    /// The charts that member made (`createdBy`) and that still have tasks (`total > 0`), read once from the chart list for the 「AIと操作」 buttons.
    func latticeCharts(createdBy botId: String) async throws -> [LatticeChartSummary] {
        let list: LatticeChartsList = try await api.get(LatticeChartsModel.path)
        return list.charts.filter { $0.createdBy == botId && $0.total > 0 }
    }

    /// 相関図から開いた会話を戻る操作で閉じた時、その帰り先のタブへ移る。帰り先が無ければfalse。
    /// iPhoneはchatPathが空になった時、縮んだiPadは一覧の列へ戻った時に呼ぶ。
    func returnFromConversation() -> Bool {
        guard let tab = chatReturnTab else { return false }
        chatReturnTab = nil
        selectedTab = tab
        return true
    }

    private func openPendingNotification() async {
        guard case .ready = phase, let route = pendingNotification else { return }
        pendingNotification = nil
        guard route.belongs(to: serverURL) else { return }
        openConversation(route.target)
        if let id = route.requestID {
            do {
                let response: SecretRequestResponse = try await api.get("/api/secret-requests/\(id)")
                if response.request.status == "pending" { notificationSecret = response.request }
                notificationError = nil
                updateConnectionError()
            } catch let error where BellAPIError.isAuthenticationError(error) { pendingNotification = route; requireLogin(for: error) }
            catch {
                notificationError = error.localizedDescription
                updateConnectionError()
            }
        }
    }

    /// タップは画面を開いてGETで確認するだけ。接続先が違う通知は、自動で切り替え・認証・実行をしない。
    func openPendingUpdateNotification() async {
        guard case .ready = phase, let route = pendingUpdateNotification else { return }
        // 別の接続先の通知は開かずに1件だけ残す。利用者がその接続先へ切り替えて認証した後に開く。
        guard route.belongs(to: serverURL) else { return }
        pendingUpdateNotification = nil
        updatePresented = true
        await updates.refresh()
    }

    private func syncCookies(_ supplied: [HTTPCookie]? = nil) async {
        let cookies: [HTTPCookie]
        if let supplied {
            cookies = supplied
        } else {
            cookies = await webDataStore.httpCookieStore.allCookies()
        }
        for cookie in cookies where cookie.name == "CF_Authorization" && !cookie.isExpired && cookieBelongsToServer(cookie) {
            api.cookieStorage.setCookie(cookie)
        }
        publishShareCredentials()
    }

    /// 共有拡張が使う接続先・クッキー・セッショントークンを、共有Keychainへ書く（拡張は自分でログインしない）。
    /// 接続先が無い・ログアウト後は消す。書けなければ診断へ出す（拡張は「アプリを開いてログインし直してください」と案内する）。
    func publishShareCredentials() {
        publishShareCredentials(paid: localAccount.paid)
    }

    private func publishShareCredentials(paid: LocalAccount.Paid?) {
        do {
            guard let url = serverURL else { try ShareCredentials.clear(); return }
            let cookies = api.cookieStorage.cookies(for: url)?.filter { $0.name == "CF_Authorization" && !$0.isExpired } ?? []
            let snapshot = ShareCredentials.Snapshot(
                serverURL: url.absoluteString,
                cookieHeader: cookies.isEmpty ? nil : HTTPCookie.requestHeaderFields(with: cookies)["Cookie"],
                cookieExpiresAt: cookies.compactMap(\.expiresDate).min(),
                sessionToken: api.sessionToken,
                paidUntil: paid.map { $0.until ?? .distantFuture })
            // 同じ内容は書き直さない（書き直しは消してから足すので、読む側に一瞬の空白ができる）。
            if try ShareCredentials.load() == snapshot { return }
            try ShareCredentials.save(snapshot)
        } catch {
            api.diagnostics.report(error, path: "share-credentials", method: nil, observation: .write)
        }
    }

    private func cookieBelongsToServer(_ cookie: HTTPCookie) -> Bool {
        guard let host = serverURL?.host?.lowercased() else { return false }
        let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
        return host == domain || host.hasSuffix(".\(domain)")
    }
}

private extension HTTPCookie {
    var isExpired: Bool { expiresDate.map { $0 <= Date() } ?? false }
}

private extension WKHTTPCookieStore {
    func allCookies() async -> [HTTPCookie] {
        await withCheckedContinuation { continuation in
            getAllCookies { continuation.resume(returning: $0) }
        }
    }

    func deleteCookie(_ cookie: HTTPCookie) async {
        await withCheckedContinuation { continuation in
            delete(cookie) { continuation.resume() }
        }
    }
}
