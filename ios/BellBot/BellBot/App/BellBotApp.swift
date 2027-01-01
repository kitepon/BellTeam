import OSLog
import SwiftUI

@main
struct BellBotApp: App {
    @UIApplicationDelegateAdaptor(BellNotificationAppDelegate.self) private var appDelegate
    @StateObject private var store = AppStore()
    /// The whole app's phase: background only when every window is. A window's own phase would stop the events
    /// when one of several Mac windows closes, and the windows left open never report active again.
    @Environment(\.scenePhase) private var scenePhase

    init() {
        AppLanguage.applyLive()
        #if targetEnvironment(macCatalyst)
        MainWindow.noteKeyWindows()
        MainWindow.recordSizes()
        #endif
    }

    var body: some Scene {
        #if targetEnvironment(macCatalyst)
        WindowGroup(id: MainWindow.id) {
            mainContent
                .liveLanguage()
                .frame(minWidth: 860, idealWidth: 1280, minHeight: 640, idealHeight: 820)
                .background(SceneReader { MainWindow.sessionIDs[MainWindow.id] = $0.session.persistentIdentifier })
        }
        .windowResizability(.contentMinSize)
        .onChange(of: scenePhase) { _, next in sceneChanged(to: next) }

        WindowGroup("相関図", id: "work-graph") {
            WorkGraphView()
                .liveLanguage()
                .environmentObject(store)
                .tint(BellTheme.violet)
                .frame(minWidth: 480, minHeight: 360)
                .background(SceneReader { MainWindow.sessionIDs["work-graph"] = $0.session.persistentIdentifier })
        }
        .windowResizability(.contentMinSize)

        WindowGroup("工程表", id: "lattice") {
            LatticeHomeView()
                .liveLanguage()
                .environmentObject(store)
                .tint(BellTheme.violet)
                // No upper size: defaultSize caps the window on Catalyst (docs/mac-app.md).
                .frame(minWidth: 720, maxWidth: .infinity, minHeight: 520, maxHeight: .infinity)
                .background(SceneReader {
                    MainWindow.sessionIDs["lattice"] = $0.session.persistentIdentifier
                    MainWindow.openingSize($0, width: 1360, height: 860)
                })
        }
        .windowResizability(.contentMinSize)

        WindowGroup("決裁箱", id: "approvals") {
            NavigationStack { ApprovalsHomeView() }
                .liveLanguage()
                .environmentObject(store)
                .tint(BellTheme.violet)
                .frame(minWidth: 720, minHeight: 520)
                .background(SceneReader {
                    MainWindow.sessionIDs["approvals"] = $0.session.persistentIdentifier
                    MainWindow.openingSize($0, width: 1360, height: 860)
                })
        }
        .windowResizability(.contentMinSize)

        WindowGroup("メンバーを編集", id: "member-editor", for: String.self) { $botID in
            Group {
                if let botID, let bot = store.bots.first(where: { $0.id == botID }) {
                    MemberEditorWindow(bot: bot)
                        .environmentObject(store)
                } else {
                    ContentUnavailableView("メンバーが見つかりません", systemImage: "person.crop.circle.badge.questionmark")
                }
            }
            .liveLanguage()
        }
        .windowResizability(.contentMinSize)
        #else
        WindowGroup { mainContent.liveLanguage() }
            .onChange(of: scenePhase) { _, next in sceneChanged(to: next) }
        #endif
    }

    private func sceneChanged(to next: ScenePhase) {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("-bellbot-preview") }) { return }
        #endif
        store.sceneChanged(to: next)
    }

    private var mainContent: some View {
        RootView()
            .environmentObject(store)
            .tint(BellTheme.violet)
            .task {
                #if DEBUG
                if ProcessInfo.processInfo.arguments.contains(where: { $0.hasPrefix("-bellbot-preview") }) {
                    store.preparePreview()
                    PreviewSnapshot.scheduleIfRequested()
                    if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-events") {
                        store.startEvents()
                    }
                    if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-reporting") {
                        await store.billing.connect()
                    }
                } else {
                    await store.bootstrap()
                }
                #else
                await store.bootstrap()
                #endif
            }
    }
}

#if targetEnvironment(macCatalyst)
/// 窓は種類ごとに1つ。本体の窓は相関図の窓から会話を開く時に前へ出す（work-graph behavior-spec.md「Tap or click on a member」）。
/// 相関図・工程表の窓もサイドバーから押すたびに増やさず、開いていれば前へ出す（Owner 2026-11-15）。
@MainActor
enum MainWindow {
    static let id = "main"
    /// WindowGroupのid → その窓のscene session。
    static var sessionIDs: [String: String] = [:]

    /// The crash report names the key window's screen; the main window's own screen comes from its route.
    static func noteKeyWindows() {
        NotificationCenter.default.addObserver(forName: UIWindow.didBecomeKeyNotification, object: nil, queue: .main) { note in
            MainActor.assumeIsolated {
                guard let session = (note.object as? UIWindow)?.windowScene?.session.persistentIdentifier else { return }
                let screen: BellCrashContext.Screen? = switch sessionIDs.first(where: { $0.value == session })?.key {
                case "approvals": .approvals
                case "lattice": .lattice
                case "work-graph": .other
                default: nil
                }
                BellCrashContext.shared?.note(focus: screen)
            }
        }
    }

    /// Numbers only, for the unreproduced width stop of the chart and approvals windows (docs/mac-app.md). Reads, never writes.
    static func recordSizes() {
        for event in ["NSWindowDidEndLiveResizeNotification", "NSApplicationDidChangeScreenParametersNotification"] {
            NotificationCenter.default.addObserver(forName: Notification.Name(event), object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { logSizes(event) }
            }
        }
    }

    private static func logSizes(_ event: String) {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let recorded = ["lattice", "approvals"].compactMap { id -> String? in
            guard let scene = scenes.first(where: { $0.session.persistentIdentifier == sessionIDs[id] }) else { return nil }
            let limits = scene.sizeRestrictions
            return "\(id) frame=\(scene.effectiveGeometry.systemFrame) min=\(limits?.minimumSize ?? .zero) max=\(limits?.maximumSize ?? .zero)"
        }
        guard !recorded.isEmpty else { return }
        // UIKit does not say which NSWindow is a scene's, so every AppKit window is listed; the reader matches them by size.
        let app = (NSClassFromString("NSApplication") as? NSObject.Type)?.value(forKey: "sharedApplication") as? NSObject
        let windows = (app?.value(forKey: "windows") as? [NSObject] ?? []).map { window in
            let numbers = ["frame", "maxSize", "contentMaxSize", "styleMask"].map { "\($0)=\(window.value(forKey: $0) ?? "none")" }
            let screen = (window.value(forKey: "screen") as? NSObject)?.value(forKey: "visibleFrame") ?? "none"
            return "\(numbers.joined(separator: " ")) visibleFrame=\(screen)"
        }
        let line = (["window sizes \(event)"] + recorded + windows).joined(separator: " | ")
        Logger(subsystem: "app.bellteam.bellbot", category: "diagnostics").notice("\(line, privacy: .public)")
    }

    /// Opening size of a new Mac window. A request, not a limit: defaultSize caps the window on Catalyst (docs/mac-app.md).
    /// A restored window keeps the Owner's size: its session already carries the mark.
    static func openingSize(_ scene: UIWindowScene, width: CGFloat, height: CGFloat) {
        let key = "openingSizeApplied"
        guard scene.session.userInfo?[key] == nil else { return }
        scene.session.userInfo = (scene.session.userInfo ?? [:]).merging([key: true]) { $1 }
        let frame = CGRect(origin: scene.effectiveGeometry.systemFrame.origin, size: CGSize(width: width, height: height))
        scene.requestGeometryUpdate(.Mac(systemFrame: frame)) { NSLog("opening size refused: %@", "\($0)") }
    }

    /// 開いているその窓を前へ出す。無ければopenで開く。
    static func bringToFront(_ windowID: String = id, open: () -> Void, failed: @escaping @MainActor (Error) -> Void) {
        guard let sessionID = sessionIDs[windowID],
              let session = UIApplication.shared.openSessions.first(where: { $0.persistentIdentifier == sessionID }) else { open(); return }
        UIApplication.shared.requestSceneSessionActivation(session, userActivity: nil, options: nil) { error in
            Task { @MainActor in failed(error) }
        }
    }
}

/// 載せた窓のsceneを1回だけ知らせる。
private struct SceneReader: UIViewRepresentable {
    let onAttach: (UIWindowScene) -> Void

    func makeUIView(context: Context) -> WindowObserver {
        let view = WindowObserver()
        view.onAttach = onAttach
        return view
    }

    func updateUIView(_ uiView: WindowObserver, context: Context) {}
}

private final class WindowObserver: UIView {
    var onAttach: ((UIWindowScene) -> Void)?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if let scene = window?.windowScene {
            onAttach?(scene)
            onAttach = nil
        }
    }
}

private struct MemberEditorWindow: View {
    let bot: Bot
    @Environment(\.dismissWindow) private var dismissWindow
    @State private var sizeError: String?

    var body: some View {
        BotEditor(initial: bot) { dismissWindow(id: "member-editor", value: bot.id) }
            .frame(minWidth: 600, minHeight: 500)
            .background(MemberEditorWindowGeometry(errorMessage: $sizeError))
            .overlay(alignment: .top) {
                if let sizeError {
                    Text("編集ウィンドウのサイズを変更できませんでした: \(sizeError)")
                        .font(.footnote).foregroundStyle(BellTheme.danger)
                        .padding(8).background(.regularMaterial)
                }
            }
    }
}

private struct MemberEditorWindowGeometry: UIViewRepresentable {
    @Binding var errorMessage: String?

    func makeUIView(context: Context) -> WindowObserver {
        let view = WindowObserver()
        view.onAttach = { scene in
            var frame = scene.effectiveGeometry.systemFrame
            frame.size = CGSize(width: 1120, height: 900)
            scene.requestGeometryUpdate(UIWindowScene.GeometryPreferences.Mac(systemFrame: frame)) { error in
                Task { @MainActor in errorMessage = error.localizedDescription }
            }
        }
        return view
    }

    func updateUIView(_ uiView: WindowObserver, context: Context) {}
}
#endif

private struct RootView: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase

    @ViewBuilder private var appView: some View {
        #if targetEnvironment(macCatalyst)
        DesktopWorkspaceView().safeAreaInset(edge: .top) { LoginRequestBanner() }
        #else
        if UIDevice.current.userInterfaceIdiom == .pad {
            DesktopWorkspaceView().safeAreaInset(edge: .top) { LoginRequestBanner() }
        } else {
            BellTabs().safeAreaInset(edge: .top) { LoginRequestBanner() }
        }
        #endif
    }

    var body: some View {
        ReadyGate(billing: store.billing) { Group {
            switch store.phase {
            case .checking:
                ZStack {
                    BellBackground()
                    ProgressView(store.serverPreparing ? "サーバーの準備中です" : "BellTeamを開いています")
                        .font(.subheadline)
                }
            case .setup:
                ServerSetupView()
            case .onboarding:
                OnboardingView()
            case .signIn:
                LoginView()
            case .serverLogin:
                if let model = store.serverLogin { ServerLoginView(model: model) }
            case .ready:
                #if DEBUG
                if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-avatar-crop") {
                    PreviewAvatarCropView()
                } else if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-server-setup") {
                    ServerSetupView()
                } else if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-billing") {
                    // 切替の版の画面確認（a485）: 設定の「利用と課金」の2枚のカードだけ。本番の運営のURLで起動して見る。
                    ScrollView { VStack(spacing: 16) { StoreAccountCard(); SubscriptionCard() }.padding() }
                } else if let state = ["notjoined", "removed", "signingin", "waiting", "failed", "live"].first(where: { ProcessInfo.processInfo.arguments.contains("-bellbot-preview-child-join-\($0)") }) {
                    ChildJoinPreview(state: state)
                } else if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-chat") {
                    NavigationStack { ConversationView(target: .bot("bot-one")) }
                } else if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-markdown") {
                    NavigationStack { ConversationView(target: .bot("bot-two")) }
                } else {
                    appView.modifier(ApprovalsRunner(model: store.approvals))
                }
                #else
                appView.modifier(ApprovalsRunner(model: store.approvals))
                #endif
            case .failure(let message):
                ConnectionFailureView(detail: message)
            }
        } }
        .modifier(LocalLinkHost(account: store.localAccount, openChild: { try await store.approvals.link.take($0) }))
        // The first screen needs the device's own store read before any server: start it here, not after the server answers.
        .task {
            #if DEBUG
            // The other previews show screens past the gate: no store check for them (the first-screen one sets its own request below).
            let arguments = ProcessInfo.processInfo.arguments
            if arguments.contains(where: { $0.hasPrefix("-bellbot-preview") }) && !arguments.contains("-bellbot-preview-first-screen-qr") { return }
            #endif
            await store.localAccount.start()
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-first-screen-qr") { store.localAccount.setPreviewRequest("lbq4:preview", code: "https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbc1:preview-not-a-real-code") }
            #endif
        }
        .sheet(isPresented: $store.updatePresented) { UpdateView(updates: store.updates).bellEditorSheet() }
        .alert(AccountDeletionWords.doneTitle, isPresented: $store.accountDeleted) {
            Button("閉じる", role: .cancel) { }
        } message: { Text(AccountDeletionWords.done) }
        #if DEBUG
        .safeAreaInset(edge: .top) {
            if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-notification") {
                PreviewNotificationControls()
            }
        }
        #endif
    }
}

/// The phone camera opens the app from the billing QR's link (https://login-billing.kitepon.dev/join/…): the link goes to the library's answer, and its confirmation sheet lives here, on any screen.
private struct LocalLinkHost: ViewModifier {
    @ObservedObject var account: LocalAccount
    let openChild: (String) async throws -> Void

    func body(content: Content) -> some View {
        content
            .onOpenURL { url in Task { await account.open(link: url, child: openChild) } }
            .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                if let url = activity.webpageURL { Task { await account.open(link: url, child: openChild) } }
            }
            .sheet(item: Binding(get: { account.approval }, set: { if $0 == nil { account.answer(false) } })) { prompt in
                LocalApprovalSheet(role: prompt.role) { account.answer($0) }
            }
            .sheet(item: $account.returnLink) { back in LocalReturnSheet(back: back) { account.returnLink = nil } }
            .confirmationDialog("別の端末を承認する", isPresented: Binding(get: { account.choosingProvider }, set: { if !$0 { account.chooseProvider(nil) } }), titleVisibility: .visible) {
                Button("Appleでサインイン") { account.chooseProvider("apple") }
                Button("Googleでサインイン") { account.chooseProvider("google") }
                Button("やめる", role: .cancel) { account.chooseProvider(nil) }
            }
            .alert(item: $account.outcome) { result in
                Alert(title: Text(result.title ?? (result.isError ? "承認できませんでした" : "別の端末を承認しました")), message: Text(result.code.map { "\(result.text)（\($0)）" } ?? result.text), dismissButton: .default(Text("閉じる")))
            }
    }
}

/// The server could not be reached: what happened in plain words, where we tried, and the two ways out.
private struct ConnectionFailureView: View {
    let detail: String
    @EnvironmentObject private var store: AppStore
    @State private var showingDetail = false
    @State private var confirmingChange = false
    @State private var retrying = false

    var body: some View {
        ZStack {
            BellBackground()
            VStack(spacing: 18) {
                SettingsIconTile(symbol: "wifi.exclamationmark", tint: .orange, side: 64)
                VStack(spacing: 8) {
                    Text("BellTeamにつながりません").font(.title2.bold()).foregroundStyle(BellTheme.ink)
                    Text("サーバーが動いているか、この端末が同じネットワークにいるかを確かめてから、もう一度試してください。")
                        .font(.subheadline).foregroundStyle(BellTheme.muted).multilineTextAlignment(.center)
                    if let host = store.serverURL?.host() {
                        Label("接続先 \(host)", systemImage: "server.rack")
                            .font(.footnote).foregroundStyle(BellTheme.muted)
                    }
                }
                VStack(spacing: 10) {
                    Button {
                        retrying = true
                        Task { await store.retryBootstrapNow(); retrying = false }
                    } label: {
                        Text(retrying || store.bootstrapping ? "接続しています…" : "もう一度試す").frame(maxWidth: 280)
                    }
                    .buttonStyle(.bellPrimary).controlSize(.large)
                    .disabled(retrying || store.bootstrapping)
                    .accessibilityIdentifier("connection-retry")
                    Button("接続先を変更") { confirmingChange = true }
                        .buttonStyle(.bordered).disabled(retrying)
                        .accessibilityIdentifier("connection-change-server")
                }
                DisclosureGroup("詳細", isExpanded: $showingDetail) {
                    Text(detail).font(.caption).foregroundStyle(BellTheme.muted).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .font(.footnote).frame(maxWidth: 360)
            }
            .padding(28)
            .frame(maxWidth: 460)
            .bellCard()
            .padding(24)
        }
        .confirmationDialog("接続先を変更しますか？", isPresented: $confirmingChange, titleVisibility: .visible) {
            Button("接続先を変更") { Task { await store.changeServer() } }
        } message: {
            Text("今のサーバーからログアウトして、接続先の入力に戻ります。")
        }
    }
}

/// iPhoneの「相関図」タブ：相関図と工程表を上の切り替えで行き来する（タブを6つにしない）。
private struct TeamBoardTab: View {
    enum Board: String, CaseIterable {
        case graph = "相関図", lattice = "工程表"
        var title: String { self == .graph ? String(localized: "相関図") : String(localized: "工程表") }
    }
    @SceneStorage("team-board") private var board = Board.graph
    @EnvironmentObject private var store: AppStore

    var body: some View {
        // 切り替えは上に縦に並べる（重ねると工程表のナビゲーションバーと重なる）。
        VStack(spacing: 0) {
            Picker(String(localized: "settings.display.title", defaultValue: "表示"), selection: $board) {
                ForEach(Board.allCases, id: \.self) { Text($0.title).tag($0) }
            }
            .pickerStyle(.segmented)
            .frame(width: 220)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity)
            .background(board == .lattice ? LatticePalette.canvas : BellTheme.canvas)
            .accessibilityIdentifier("team-board-picker")
            switch board {
            case .graph: WorkGraphView()
            case .lattice: LatticeHomeView(returnTab: 4)
            }
        }
        .onChange(of: store.latticeOpenRequest, initial: true) { _, id in if id != nil { board = .lattice } }
        #if DEBUG
        .onAppear { if ProcessInfo.processInfo.arguments.contains("-bellbot-open-lattice") { board = .lattice } }
        #endif
    }
}

private struct BellTabs: View {
    @EnvironmentObject private var store: AppStore

    var body: some View {
        TabView(selection: $store.selectedTab) {
            HomeView()
                .tabItem { Label("会話", systemImage: "bubble.left.and.bubble.right.fill") }
                .tag(0)
            SchedulesView()
                .tabItem { Label("予定", systemImage: "calendar") }
                .tag(1)
            GoalsView()
                .tabItem { Label("ゴール", systemImage: "target") }
                .tag(3)
            TeamBoardTab()
                .tabItem { Label("相関図", systemImage: "point.3.connected.trianglepath.dotted") }
                .tag(4)
            SettingsView()
                .tabItem { Label("設定", systemImage: "person.crop.circle") }
                .tag(2)
        }
        #if DEBUG
        .onAppear {
            if ProcessInfo.processInfo.arguments.contains("-bellbot-open-lattice") { store.selectedTab = 4 }
            if ProcessInfo.processInfo.arguments.contains("-bellbot-open-approvals") { store.approvalsScreenOpen = true }
        }
        #endif
        .sheet(item: $store.notificationSecret) { request in
            SecretInputSheet(request: request) { _ in store.eventRevision += 1 }
                .environmentObject(store)
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if let error = store.connectionError {
                Text(error)
                    .accessibilityIdentifier("connection-error")
                    .font(.caption)
                    .foregroundStyle(BellTheme.danger)
                    .lineLimit(2)
                    .frame(maxWidth: .infinity)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(.regularMaterial)
            }
        }
    }
}

#if DEBUG
/// -bellbot-preview-child-join-<state>: the child-join screen in one state, no component, for screenshots.
private struct ChildJoinPreview: View {
    @StateObject private var source: PreviewChildJoin
    private let live: Bool

    init(state: String) {
        live = state == "live"
        let value: ChildJoinState = switch state {
        case "removed": .notJoined(reason: "removed")
        case "signingin": .signingIn(provider: "apple")
        case "waiting": .waitingForParent(qrLink: "https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbq4:preview", expiresAt: Date().addingTimeInterval(300), code: "https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbc1:preview-not-a-real-code")
        case "failed": .failed(code: "other_account")
        case "live": .joined
        default: .notJoined(reason: nil)
        }
        _source = StateObject(wrappedValue: PreviewChildJoin(value))
    }

    var body: some View {
        if live { VStack { Spacer(); ChildJoinLiveBlock(source: source).padding() } } else { ChildJoinView(source: source) }
    }
}
#endif
