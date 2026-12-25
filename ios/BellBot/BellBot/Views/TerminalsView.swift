import SwiftUI
#if targetEnvironment(macCatalyst)
import UniformTypeIdentifiers
#endif

// F-SEAT-HOST P2 screens (docs/architecture/modules/apple/terminals.md). Keys show only their state and source, never a value or op://.

private var unsupportedLine: String { String(localized: "このBellTeamはまだ端末の登録に対応していません") }

#if DEBUG
/// `-bellbot-preview-terminal add | addmac | detail:<id> | check:<id> | hostkey:<id> | edit:<id> | setkey:<id> | login:<id> | authorize:<id> | attest:<id> | otherways:<id>` opens that state for screenshots
/// (`authorize` runs the check and opens the Mac-login card, `authorized` submits it with a throwaway value and waits for the outcome; `addmac` presses 「このMacを追加」, `attest` presses 「このMacを確かめる」 and opens 「ほかの方法」, `otherways` only opens it; `-bellbot-preview-remote-login off` makes the loopback probe answer off).
enum TerminalPreviewRoute {
    static var value: (action: String, id: String?)? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-bellbot-preview-terminal"), arguments.indices.contains(index + 1) else { return nil }
        let parts = arguments[index + 1].split(separator: ":", maxSplits: 1).map(String.init)
        return (parts[0], parts.count > 1 ? parts[1] : nil)
    }
}
#endif

/// S1: opens System Settings > General > Sharing, where Remote Login is switched on.
private struct SharingSettingsButton: View {
    var body: some View {
        Button("共有設定を開く", systemImage: "gearshape") { UIApplication.shared.open(ThisMac.sharingSettingsURL) }
            .accessibilityIdentifier("open-sharing-settings")
    }
}

/// One calm line for a BellTeam without the feature; never a red banner.
struct TerminalsCalmLine: View {
    let text: String
    var identifier = "terminals-unsupported"
    var body: some View {
        Label(text, systemImage: "info.circle")
            .font(BellTheme.detailFont)
            .foregroundStyle(BellTheme.muted)
            .accessibilityIdentifier(identifier)
    }
}

struct TerminalListPage: View {
    var showsHeader = true
    @EnvironmentObject private var store: AppStore
    @Environment(\.settingsNavigator) private var navigator
    @State private var adding = false
    @State private var openID: String?

    var body: some View {
        Form {
            if showsHeader { Section { SettingsPageHeader(page: .terminals) }.listRowBackground(Color.clear) }
            switch store.terminals.state {
            case .notLoaded:
                Section { ProgressView("端末の一覧を読み込んでいます…") }
            case .unsupported:
                Section { TerminalsCalmLine(text: unsupportedLine) }
            case .failed(let message):
                Section {
                    SettingsBanner(message: message)
                    Button("もう一度読み込む", systemImage: "arrow.clockwise") { Task { await store.refreshTerminals() } }
                        .disabled(store.terminals.loading)
                }
            case .supported(let list):
                Section {
                    if list.isEmpty {
                        Text("まだ端末がありません。メンバーの席を動かすMac・Windows PC・Linuxマシンを登録します。")
                            .font(BellTheme.detailFont).foregroundStyle(BellTheme.muted)
                    }
                    ForEach(list) { terminal in
                        SettingsNavLink(title: terminal.terminalId, chevron: true) { TerminalDetailPage(terminalId: terminal.terminalId) } label: {
                            TerminalRow(terminal: terminal, check: store.terminals.checks[terminal.terminalId])
                        }
                        .accessibilityIdentifier("terminal-row-\(terminal.terminalId)")
                    }
                    Button("端末を追加", systemImage: "plus") { adding = true }
                        .accessibilityIdentifier("add-terminal")
                } header: {
                    BellSectionHeader(String(localized: "登録した端末"))
                } footer: { Group {
                    Text("メンバーの席を、BellTeamの外のMac・Windows PC・Linuxマシンで動かす時に使います。鍵は状態だけを表示し、中身は表示しません。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
                }
                if let error = store.terminals.readError {
                    Section { SettingsBanner(message: String(localized: "最新の一覧を読み込めませんでした。前に読んだ一覧を表示しています。"), detail: error) }
                }
            }
        }
        .settingsSubPage()
        .navigationTitle("端末")
        .navigationBarTitleDisplayMode(.inline)
        .task {
            await store.refreshTerminals()
            #if DEBUG
            if let route = TerminalPreviewRoute.value {
                if route.action == "add" || route.action == "addmac" { adding = true }
                else if let navigator, let id = route.id { navigator.push(title: id, AnyView(TerminalDetailPage(terminalId: id).environmentObject(store))) }
                else { openID = route.id }
            }
            #endif
        }
        .refreshable { await store.refreshTerminals() }
        .navigationDestination(item: $openID) { TerminalDetailPage(terminalId: $0) }
        .sheet(isPresented: $adding) { TerminalEditor(initial: nil).environmentObject(store).bellEditorSheet() }
    }
}

private struct TerminalRow: View {
    let terminal: Terminal
    let check: TerminalCheck?

    var body: some View {
        HStack(spacing: 12) {
            SettingsIconTile(symbol: "desktopcomputer", tint: .cyan)
            VStack(alignment: .leading, spacing: 3) {
                Text(terminal.terminalId).font(.body.weight(.medium))
                Text("\(terminal.address) · \(terminal.osLabel) · \(terminal.ownerLabel)")
                    .font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).lineLimit(2)
                HStack(spacing: 10) {
                    KeyBadge(kind: .ssh, terminal: terminal)
                    if terminal.sudoKeyConfigured || terminal.sudoKeyPending { KeyBadge(kind: .sudo, terminal: terminal) }
                    if let check { ReachabilityBadge(check: check) }
                }
            }
        }
        .padding(.vertical, 3)
    }
}

private struct KeyBadge: View {
    let kind: TerminalKeyKind
    let terminal: Terminal
    var body: some View {
        let look = KeyLook(terminal.key(kind), configured: kind == .ssh ? terminal.sshKeyConfigured : terminal.sudoKeyConfigured)
        BellBadge(text: "\(kind.title) \(look.text)", tone: look.tone, symbol: look.symbol)
    }
}

/// An older body (`.unsupported`) still reports configured / missing.
private struct KeyLook {
    let text: String
    let symbol: String
    let tone: SettingsTone
    /// 未設定 looks like every other 未設定 of the settings (gray with the dashed circle), not like a failure.
    init(_ state: TerminalKeyState, configured: Bool) {
        switch state {
        case .pending: (text, symbol, tone) = (state.status, "hourglass", .violet)
        case .configured: (text, symbol, tone) = (state.status, "checkmark.circle.fill", .green)
        case .missing: (text, symbol, tone) = (state.status, "circle.dashed", .gray)
        case .unsupported: (text, symbol, tone) = configured ? (String(localized: "設定済み"), "checkmark.circle.fill", .green) : (String(localized: "未設定"), "circle.dashed", .gray)
        }
    }
}

private struct KeyRequestSheetItem: Identifiable {
    let kind: TerminalKeyKind
    let request: SecretRequest
    var id: String { request.id }
}

private struct LoginSheetItem: Identifiable {
    let request: SecretRequest
    var id: String { request.id }
}

/// つながるか. `check` is the result of a check made in this app; without one the badge says it has not been checked.
/// shortcut: no server-side last result until `lastCheck` (PR #1078) is returned; then read it here instead of showing 「まだ確かめていません」.
private struct ReachabilityBadge: View {
    let check: TerminalCheck?
    var body: some View {
        if let check {
            BellBadge(text: check.summary, tone: check.reachable ? .green : .orange,
                      symbol: check.reachable ? "bolt.horizontal.circle.fill" : "bolt.horizontal.circle")
        } else {
            BellBadge(text: String(localized: "まだ確かめていません"), tone: .gray, symbol: "bolt.horizontal.circle")
        }
    }
}

struct TerminalDetailPage: View {
    let terminalId: String
    @EnvironmentObject private var store: AppStore
    @State private var editing = false
    @State private var confirmingHostKey = false
    @State private var confirmingRemoval = false
    @State private var errorText: String?
    @State private var working = false
    @State private var keySheet: KeyRequestSheetItem?
    @State private var removingKey: TerminalKeyKind?
    /// POST keys answered 404 without TERMINAL_NOT_FOUND: an older BellTeam without the route.
    @State private var keysRouteMissing = false
    @State private var otherWaysOpen = false
    /// Step 4: the terminal.login card for 「このMacにこの鍵を入れる」, and the wait for its outcome (ends with the page).
    @State private var loginSheet: LoginSheetItem?
    @State private var awaiting: Task<Void, Never>?
    #if DEBUG
    /// `-bellbot-preview-terminal login:<id>`: the terminal.login card as Mika #855 sends it, without a route to ask for it yet.
    @State private var loginPreview: SecretRequest?
    #endif

    private var terminal: Terminal? { store.terminals.terminal(terminalId) }
    private var check: TerminalCheck? { store.terminals.checks[terminalId] }
    private var checking: Bool { store.terminals.checking.contains(terminalId) }
    private var attesting: Bool { store.terminals.attesting.contains(terminalId) }

    var body: some View {
        Form {
            if let terminal {
                content(terminal)
            } else {
                Section { TerminalsCalmLine(text: String(localized: "この端末の登録が見つかりません。一覧へ戻って読み直してください。")) }
            }
        }
        .settingsSubPage()
        .navigationTitle(terminalId)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button("編集") { editing = true }.disabled(terminal == nil || working)
                    .accessibilityIdentifier("edit-terminal")
            }
        }
        .sheet(isPresented: $editing) {
            if let terminal { TerminalEditor(initial: terminal).environmentObject(store).bellEditorSheet() }
        }
        .sheet(isPresented: $confirmingHostKey) {
            if let terminal { HostKeyConfirmSheet(terminal: terminal, check: check).environmentObject(store).bellEditorSheet() }
        }
        .sheet(item: $keySheet) { item in
            SecretInputSheet(request: item.request, title: String(localized: "\(terminalId)の\(item.kind.title)")) { _ in
                Task { await store.refreshTerminals() }
            }
            .environmentObject(store)
            .bellEditorSheet()
        }
        .sheet(item: $loginSheet) { item in
            // The server's own label (「端末 <id> のMacのログインパスワード」) is the field title; the card is paste only.
            SecretInputSheet(request: item.request, title: item.request.label.isEmpty ? nil : item.request.label) { result in
                guard result.status == "submitted" else { return }
                awaiting?.cancel()
                awaiting = Task { await store.awaitKeyAuthorization(id: terminalId, requestId: result.id) }
            }
            .environmentObject(store)
            .bellEditorSheet()
        }
        .onDisappear {
            awaiting?.cancel()
            if case .waiting? = store.terminals.authorizations[terminalId] { store.terminals.authorizations[terminalId] = nil }
        }
        #if DEBUG
        .sheet(item: $loginPreview) { request in
            SecretInputSheet(request: request) { _ in }.environmentObject(store).bellEditorSheet()
        }
        #endif
        .alert(removingKey.map { "「\(terminalId)」の\($0.title)を外しますか？" } ?? "",
               isPresented: Binding(get: { removingKey != nil }, set: { if !$0 { removingKey = nil } }), presenting: removingKey) { kind in
            Button("外す", role: .destructive) { Task { await removeKey(kind) } }
            Button("キャンセル", role: .cancel) {}
        } message: { kind in
            Text(kind == .ssh ? "外すと、鍵を設定し直すまでこの端末につなげません。設定待ちの入力欄も取り消します。"
                 : "外すと、sudoが要る作業は鍵を設定し直すまで止まります。設定待ちの入力欄も取り消します。")
        }
        .alert("「\(terminalId)」の登録を消しますか？", isPresented: $confirmingRemoval) {
            Button("登録を消す", role: .destructive) { Task { await remove() } }
            Button("キャンセル", role: .cancel) {}
        } message: {
            Text("この端末を使うメンバーの設定と、届いていないメッセージは残ります。")
        }
        #if DEBUG
        .task {
            guard let route = TerminalPreviewRoute.value, route.id == terminalId else { return }
            switch route.action {
            case "check": await runCheck()
            case "hostkey": await runCheck(); confirmingHostKey = true
            case "edit": editing = true
            case "setkey": await setKey(.ssh)
            case "otherways": otherWaysOpen = true
            case "attest": await store.attestThisMac(id: terminalId); otherWaysOpen = true
            case "authorize": await runCheck(); await authorizeKey()
            case "authorized":
                // The card's submit without typing: a throwaway value, then the real wait and automatic check.
                await runCheck()
                if let request = try? await store.requestKeyAuthorization(id: terminalId) {
                    _ = try? await store.api.finishSecretRequest(id: request.id, submission: .value("preview-only"))
                    await store.awaitKeyAuthorization(id: terminalId, requestId: request.id, interval: .milliseconds(200))
                }
            case "login":
                loginPreview = try? JSONDecoder().decode(SecretRequest.self, from: Data(#"""
                {"id":"login-preview","botId":null,"roomId":null,"toolId":"terminal-key","purpose":"terminal.login","label":"Mac login password for terminal",
                 "message":"このMacのログインパスワード（1回だけ使い、保存しません）","status":"pending","inputOptions":{"preferred":"stored","onePasswordAvailable":false}}
                """#.utf8))
            default: break
            }
        }
        #endif
    }

    @ViewBuilder
    private func content(_ terminal: Terminal) -> some View {
        // Hero: what the terminal is and its three states side by side.
        Section {
            SettingsSubHeader(symbol: "desktopcomputer", tint: .cyan, title: terminalId, line: "\(terminal.osLabel) · \(terminal.ownerLabel)")
            SettingsFlowLayout { heroBadges(terminal) }
        }
        .listRowBackground(Color.clear)
        Section(header: BellSectionHeader(String(localized: "接続先"))) {
            Label(terminal.address, systemImage: "network").textSelection(.enabled)
            if let workspaceRoot = terminal.workspaceRoot {
                VStack(alignment: .leading, spacing: 4) {
                    Text("フォルダ")
                    Text(verbatim: workspaceRoot)
                        .font(BellTheme.detailFont)
                        .foregroundStyle(BellTheme.muted)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("terminal-workspace-root")
                }
            }
            DisclosureGroup("詳細") {
                LabeledContent("ホスト", value: terminal.host).foregroundStyle(.primary, BellTheme.muted)
                LabeledContent("ユーザー", value: terminal.user).foregroundStyle(.primary, BellTheme.muted)
                LabeledContent("ポート", value: String(terminal.port)).foregroundStyle(.primary, BellTheme.muted)
                LabeledContent("OS", value: terminal.osLabel).foregroundStyle(.primary, BellTheme.muted)
                LabeledContent("持ち主", value: terminal.ownerLabel).foregroundStyle(.primary, BellTheme.muted)
            }
            .font(BellTheme.detailFont)
        }
        // The hero badge already says 「まだ確かめていません」; this card exists only once there is a result (or a key request) to explain.
        if check != nil || store.terminals.authorizations[terminalId] != nil {
            Section(header: BellSectionHeader(String(localized: "つながるか"))) {
                if let check {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            ReachabilityBadge(check: check)
                            Spacer()
                            if let at = check.observedAt { Text(BellDate.short(at)).font(.caption).foregroundStyle(BellTheme.muted) }
                        }
                        if let explanation = check.explanation(os: terminal.os) {
                            Text(explanation).font(BellTheme.detailFont).fixedSize(horizontal: false, vertical: true)
                        }
                        if let action = check.extraAction {
                            Text("サーバーの案内: \(action)").font(.caption).foregroundStyle(BellTheme.muted).textSelection(.enabled)
                        }
                    }
                    .padding(.vertical, 2)
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier("terminal-reachability")
                }
                checkActions(terminal)
            }
        }
        Section {
            SettingsMainButton(title: String(localized: "つながるか確かめる"), busyTitle: String(localized: "確かめています…"), busy: checking, identifier: "check-terminal") {
                Task { await runCheck() }
            }
            .disabled(working)
            .settingsButtonRow()
        } footer: { Group {
            Text("SSHで一度だけつないで、すぐに閉じます。メンバーの席は起動しません。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
        }
        Section {
            LabeledContent("ホスト鍵") {
                Label(hostKeyStatus(terminal), systemImage: !terminal.hostTrusted || hostKeyReported ? "exclamationmark.shield" : "checkmark.shield.fill")
                    .foregroundStyle(!terminal.hostTrusted || hostKeyReported ? BellTheme.warning : BellTheme.mintText)
            }
            // Already trusted (and not reported changed): nothing to confirm, so the button is not offered.
            if ThisMac.isThisMac && ThisMac.owns(host: terminal.host) && (!terminal.hostTrusted || hostKeyReported) {
                Button {
                    Task { await store.attestThisMac(id: terminalId) }
                } label: {
                    HStack {
                        Label("このMacを確かめる", systemImage: "checkmark.shield")
                        if attesting { Spacer(); ProgressView() }
                    }
                }
                .disabled(attesting || working)
                .accessibilityIdentifier("attest-this-mac")
            } else if !terminal.hostTrusted && hostKeyReported {
                Text("このMacでBellTeamアプリを開くと、自動で確かめます")
                    .font(BellTheme.detailFont).foregroundStyle(BellTheme.muted)
                    .accessibilityIdentifier("attest-hint")
            }
            if let note = store.terminals.trustNotes[terminalId] {
                Text(note.text).font(BellTheme.detailFont).accessibilityIdentifier("attest-note")
                if note.offersSharingSettings { SharingSettingsButton() }
            }
            if hostKeyReported {
                DisclosureGroup("ほかの方法", isExpanded: $otherWaysOpen) {
                    Text("そのMacにBellTeamアプリが無い時や、うまく確かめられない時は、端末で読んだ指紋を入れて確かめます。")
                        .font(BellTheme.detailFont).foregroundStyle(BellTheme.muted)
                    Button("ホスト鍵を確かめる", systemImage: "key.viewfinder") { confirmingHostKey = true }
                        .disabled(working)
                        .accessibilityIdentifier("confirm-host-key")
                }
            }
        } header: {
            BellSectionHeader(String(localized: "ホスト鍵"))
        } footer: { Group {
            Text("ホスト鍵は、つなぐ相手が本当にこの端末かを見分ける印です。端末で読んだ指紋と同じ時だけ信用します。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
        }
        Section {
            ForEach(TerminalOS.usesSudoKey(terminal.os) ? [TerminalKeyKind.ssh, .sudo] : [.ssh]) { kind in
                TerminalKeyRow(kind: kind, terminal: terminal, routeMissing: keysRouteMissing, disabled: working) {
                    Task { await setKey(kind) }
                } onRemove: { removingKey = kind }
            }
            if keysRouteMissing || !terminal.keysRouteAvailable {
                Label(TerminalKeyState.unsupported.status, systemImage: "info.circle")
                    .font(BellTheme.detailFont)
                    .foregroundStyle(BellTheme.muted)
                    .accessibilityIdentifier("terminal-keys-unsupported")
            }
        } header: {
            BellSectionHeader(String(localized: "鍵"))
        } footer: { Group {
            if terminal.keysRouteAvailable && !keysRouteMissing {
                Text("鍵は専用の入力欄だけに入れます。1Passwordの参照を先に選べます。中身や参照は、この画面にも会話にも出しません。").font(BellTheme.secondaryFont)
            } }.foregroundStyle(BellTheme.muted)
        }
        Section {
            NavigationLink { TerminalAuthenticationPage(terminalId: terminal.terminalId) } label: { Text("AIの認証") }
                .accessibilityIdentifier("terminal-ai-auth")
        } footer: { Group {
            Text("この端末にあるAIの公式ログインを、ここから進めます。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
        }
        if let maintenance = terminal.maintenance {
            Section(header: BellSectionHeader(String(localized: "Claude Codeの更新"))) {
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Claude Code")
                        Text(maintenance.text).font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).fixedSize(horizontal: false, vertical: true)
                        if let at = maintenance.observedAt {
                            Text("確かめた日時：\(BellDate.short(at))").font(.caption).foregroundStyle(BellTheme.muted)
                        }
                    }
                    Spacer(minLength: 8)
                    switch maintenance.outcome {
                    case "failed": BellBadge(text: String(localized: "更新できませんでした"), tone: .orange, symbol: "exclamationmark.triangle.fill")
                    case "updated": BellBadge(text: String(localized: "更新しました"), tone: .green, symbol: "arrow.down.circle.fill")
                    case "current": BellBadge(text: String(localized: "最新"), tone: .green, symbol: "checkmark.circle.fill")
                    default: BellBadge(text: String(localized: "確認できません"), tone: .gray, symbol: "questionmark.circle")
                    }
                }
            }
        }
        Section {
            Button("端末の登録を消す", systemImage: "trash", role: .destructive) { confirmingRemoval = true }
                .buttonStyle(.bordered).tint(.red)
                .settingsButtonRow()
                .disabled(working)
                .accessibilityIdentifier("remove-terminal")
        }
        if let errorText { Section { SettingsBanner(message: errorText) } }
    }

    @ViewBuilder
    private func heroBadges(_ terminal: Terminal) -> some View {
        ReachabilityBadge(check: check)
        KeyBadge(kind: .ssh, terminal: terminal)
        if TerminalOS.usesSudoKey(terminal.os) { KeyBadge(kind: .sudo, terminal: terminal) }
    }

    /// Evidence is not a diagnosis, so each reason offers its likely fix as a button; the check below stays available.
    @ViewBuilder
    private func checkActions(_ terminal: Terminal) -> some View {
        let state = store.terminals.authorizations[terminalId]
        if check?.offersSharingSettings == true, ThisMac.isThisMac, ThisMac.owns(host: terminal.host) { SharingSettingsButton() }
        switch state {
        case .waiting(_, let readFailed)?:
            HStack {
                ProgressView()
                Text(readFailed ? TerminalAuthorize.readFailedText : TerminalAuthorize.waitingText(os: terminal.os)).font(BellTheme.detailFont)
            }
            .accessibilityIdentifier("authorize-waiting")
        case .note(let note)?:
            Text(note.text).font(BellTheme.detailFont).accessibilityIdentifier("authorize-note")
        case nil: EmptyView()
        }
        if (state == nil && check?.offersAuthorize == true) || state?.retry == true {
            Button {
                Task { await authorizeKey() }
            } label: {
                Label("この\(TerminalOS.machine(terminal.os))にこの鍵を入れる", systemImage: "key.horizontal")
            }
            .disabled(working || checking)
            .accessibilityIdentifier("authorize-key")
        }
    }

    private func authorizeKey() async {
        working = true
        defer { working = false }
        errorText = nil
        do { if let request = try await store.requestKeyAuthorization(id: terminalId) { loginSheet = LoginSheetItem(request: request) } }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { errorText = TerminalErrorText.message(for: error) }
    }

    /// The server accepts a terminal's first host key by itself; only a check that reports a host-trust reason asks the Owner for the manual fingerprint.
    private var hostKeyReported: Bool { check?.problem == .hostKey }
    private func hostKeyStatus(_ terminal: Terminal) -> String {
        if check?.problem == .hostKey { return terminal.hostTrusted ? String(localized: "変わりました") : String(localized: "まだ確かめていません") }
        return terminal.hostTrusted ? String(localized: "信用しています") : String(localized: "まだ確かめていません")
    }

    private func runCheck() async {
        errorText = nil
        if case .note? = store.terminals.authorizations[terminalId] { store.terminals.authorizations[terminalId] = nil }
        do { try await store.checkTerminal(id: terminalId) }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { errorText = TerminalErrorText.message(for: error) }
    }

    private func setKey(_ kind: TerminalKeyKind) async {
        working = true
        defer { working = false }
        errorText = nil
        do { keySheet = KeyRequestSheetItem(kind: kind, request: try await store.requestTerminalKey(id: terminalId, kind: kind)) }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch where TerminalErrorText.isKeysUnsupported(error) { keysRouteMissing = true }
        catch { errorText = TerminalErrorText.message(for: error) }
    }

    private func removeKey(_ kind: TerminalKeyKind) async {
        working = true
        defer { working = false }
        errorText = nil
        do { try await store.removeTerminalKey(id: terminalId, kind: kind) }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch where TerminalErrorText.isKeysUnsupported(error) { keysRouteMissing = true }
        catch { errorText = TerminalErrorText.message(for: error) }
    }

    private func remove() async {
        working = true
        defer { working = false }
        errorText = nil
        do { try await store.removeTerminal(id: terminalId) }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { errorText = TerminalErrorText.message(for: error) }
    }
}

private struct TerminalKeyRow: View {
    let kind: TerminalKeyKind
    let terminal: Terminal
    let routeMissing: Bool
    let disabled: Bool
    let onSet: () -> Void
    let onRemove: () -> Void

    private var state: TerminalKeyState { routeMissing ? .unsupported : terminal.key(kind) }

    var body: some View {
        let look = KeyLook(state, configured: kind == .ssh ? terminal.sshKeyConfigured : terminal.sudoKeyConfigured)
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(kind.title)
                    Text(kind == .ssh ? "必須。これが無いと端末につなげません。" : "任意。自分の端末では不要です。")
                        .font(.caption).foregroundStyle(BellTheme.muted)
                }
                Spacer()
                VStack(alignment: .trailing, spacing: 2) {
                    BellBadge(text: look.text, tone: look.tone, symbol: look.symbol)
                    if let source = state.source { Text(source).font(.caption).foregroundStyle(BellTheme.muted) }
                }
            }
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("terminal-key-\(kind.rawValue)")
            if case .pending = state {
                Text("入力を待っています。入力欄を閉じた時は「\(state.setTitle)」でもう一度開けます。").font(.caption).foregroundStyle(BellTheme.muted)
            }
            if state != .unsupported {
                HStack(spacing: 10) {
                    Button(state.setTitle, systemImage: "key", action: onSet)
                        .accessibilityIdentifier("set-key-\(kind.rawValue)")
                    if state.removable {
                        Button("外す", systemImage: "minus.circle", role: .destructive, action: onRemove)
                            .tint(.red).foregroundStyle(BellTheme.danger)
                            .accessibilityIdentifier("remove-key-\(kind.rawValue)")
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(disabled)
            }
        }
        .padding(.vertical, 2)
    }
}

struct TerminalEditor: View {
    let initial: Terminal?
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var draft: TerminalDraft
    @State private var attempted = false
    @State private var saving = false
    @State private var errorText: String?
    @State private var showingWorkspacePicker = false
    #if targetEnvironment(macCatalyst)
    @State private var choosingLocalFolder = false
    #endif
    /// S1 (Mac only): what the loopback probe of port 22 said, and the line when no address could be read.
    @State private var remoteLogin: ThisMac.RemoteLogin?
    @State private var addressMissing = false

    init(initial: Terminal?) {
        self.initial = initial
        _draft = State(initialValue: initial.map(TerminalDraft.init) ?? TerminalDraft())
    }

    private var problems: [TerminalDraft.Field: String] { draft.problems(isNew: initial == nil) }
    /// 「このMacを追加」 only while a new macOS terminal is being added on the Mac app.
    private var addsThisMac: Bool { initial == nil && ThisMac.isThisMac && draft.os == TerminalOS.macos.rawValue }
    private var machine: String { TerminalOS.machine(draft.os) }

    private var canBrowseRegisteredTerminal: Bool {
        guard let initial else { return false }
        return draft.host == initial.host && draft.user == initial.user && draft.os == initial.os
            && TerminalDraft.portNumber(draft.port) == initial.port
    }


    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SettingsSubHeader(symbol: "desktopcomputer", tint: .cyan, title: initial?.terminalId ?? String(localized: "端末を追加"),
                                      line: initial == nil ? String(localized: "メンバーの席を動かす、外のMac・Windows PC・Linuxマシンを登録します。") : String(localized: "接続先と持ち主を直します。"))
                }
                .listRowBackground(Color.clear)
                if addsThisMac { thisMacSection }
                // Step 1 off this Mac: the one precondition nobody can see from here, said before the form (per OS).
                if initial == nil && !addsThisMac {
                    Section {
                        Label("\(TerminalOS.sshStep(draft.os))BellTeamがSSHでつなぐのに必要です。", systemImage: "info.circle")
                            .font(BellTheme.detailFont).foregroundStyle(BellTheme.muted)
                            .accessibilityElement(children: .combine)
                            .accessibilityIdentifier("remote-login-precondition")
                    }
                }
                Section {
                    if initial == nil {
                        field(String(localized: "端末の名前（あとで変えられません）"), .terminalId, prompt: "owner-macbook", text: $draft.terminalId, identifier: "端末ID")
                    } else {
                        LabeledContent("端末の名前", value: draft.terminalId).foregroundStyle(.primary, BellTheme.muted)
                    }
                } header: {
                    BellSectionHeader(String(localized: "端末"))
                } footer: { Group {
                    Text(initial == nil ? "英小文字・数字・ハイフンで付けます。" : "名前は変えられません。")
                        .font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
                }
                Section {
                    field(String(localized: "ホスト"), .host, prompt: "192.168.1.12", text: $draft.host)
                    field(String(localized: "ユーザー"), .user, prompt: "alice", text: $draft.user)
                    field(String(localized: "ポート"), .port, prompt: "22", text: $draft.port, numeric: true)
                    Picker("OS", selection: $draft.os) {
                        ForEach(TerminalOS.allCases) { Text($0.label).tag($0.rawValue) }
                        if TerminalOS(rawValue: draft.os) == nil { Text(draft.os).tag(draft.os) }
                    }
                    .accessibilityIdentifier("terminal-os-picker")
                } header: {
                    BellSectionHeader(String(localized: "SSHの接続先"))
                } footer: { Group {
                    Text("端末のOSを選びます。フォルダのパスの形と、つなぐための案内がOSで変わります。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
                }
                workspaceSection
                Section {
                    Picker("持ち主", selection: $draft.accountOwner) {
                        Text("自分の端末").tag("owner")
                        Text("その端末の持ち主").tag("terminal-owner")
                    }
                    .pickerStyle(.inline)
                    .labelsHidden()
                    .accessibilityIdentifier("terminal-owner-picker")
                } header: {
                    BellSectionHeader(String(localized: "持ち主"))
                } footer: { Group {
                    Text(draft.accountOwner == "owner"
                         ? "あなた自身の\(machine)です。メンバーはあなたのClaudeアカウントを使えます。"
                         : "ほかの人の\(machine)です。その端末のClaudeログインを使い、あなたのアカウントは渡りません。")
                        .font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
                }
                Section {
                    Text(TerminalOS.usesSudoKey(draft.os) ? "SSH鍵とsudo鍵は、登録した後に端末の画面で設定します。鍵の中身はここに入れません。"
                         : "SSH鍵は、登録した後に端末の画面で設定します。Windowsはsudo鍵を使いません。鍵の中身はここに入れません。")
                        .font(BellTheme.detailFont).foregroundStyle(BellTheme.muted)
                }
                // The one primary button; a failure is written right under it.
                Section {
                    SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"), busy: saving, identifier: "save-terminal") { Task { await save() } }
                        .settingsButtonRow()
                    if let errorText { SettingsBanner(message: errorText) }
                }
            }
            .settingsSubPage()
            .disabled(saving)
            .sheet(isPresented: $showingWorkspacePicker) {
                TerminalFolderPickerSheet(terminalId: draft.terminalId, store: store) { draft.workspaceRootInput = $0 }
            }
            #if targetEnvironment(macCatalyst)
            .fileImporter(isPresented: $choosingLocalFolder, allowedContentTypes: [.folder]) { result in
                switch result {
                case .success(let folder): draft.workspaceRootInput = folder.path
                case .failure(let error): errorText = BellAPIError.operationFailureMessage(error)
                }
            }
            #endif
            #if DEBUG
            .task { if addsThisMac, TerminalPreviewRoute.value?.action == "addmac" { await fillThisMac() } }
            #endif
            .navigationTitle(initial == nil ? "端末を追加" : "端末を編集")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("キャンセル") { dismiss() }.disabled(saving) }
            }
        }
    }

    private var workspaceSection: some View {
        Section {
            field(String(localized: "フォルダ"), .workspaceRoot, prompt: TerminalWorkspaceRoot.defaultPath(user: draft.user, os: draft.os),
                  text: $draft.workspaceRootInput, identifier: "workspace-root")
            #if targetEnvironment(macCatalyst)
            if draft.os == TerminalOS.macos.rawValue && draft.user == ThisMac.userName && ThisMac.owns(host: draft.host) {
                Button("フォルダを選ぶ", systemImage: "folder") { choosingLocalFolder = true }
                    .accessibilityIdentifier("choose-terminal-workspace")
            } else if canBrowseRegisteredTerminal && !store.terminals.foldersUnsupported {
                browseRemoteWorkspace
            }
            #else
            if canBrowseRegisteredTerminal && !store.terminals.foldersUnsupported { browseRemoteWorkspace }
            #endif
        } header: {
            BellSectionHeader("BellTeam")
        }
    }

    private var browseRemoteWorkspace: some View {
        Button("フォルダを選ぶ", systemImage: "folder") { showingWorkspacePicker = true }
            .accessibilityIdentifier("choose-terminal-workspace")
    }

    /// S1: fills this Mac's facts into the form (still editable) and says whether Remote Login answers on loopback.
    private var thisMacSection: some View {
        Section {
            Button("このMacを追加", systemImage: "laptopcomputer") { Task { await fillThisMac() } }
                .accessibilityIdentifier("add-this-mac")
            if addressMissing {
                Text("このMacのIPv4アドレスを読み取れませんでした。ホストを入れてください。").font(BellTheme.detailFont)
            }
            switch remoteLogin {
            case .off?:
                Text("このMacのリモートログインがオフです。BellTeamがSSHでつなぐには、オンにします。")
                    .font(BellTheme.detailFont).accessibilityIdentifier("remote-login-off")
                SharingSettingsButton()
            case .unknown?:
                Text("リモートログインがオンかどうかを確かめられませんでした。").font(BellTheme.detailFont).foregroundStyle(BellTheme.muted)
            default: EmptyView()
            }
        } footer: { Group {
            Text("このMacのアドレスとユーザー名を入れます。入れたあとも直せます。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
        }
    }

    private func fillThisMac() async {
        let host = ThisMac.primaryIPv4()
        addressMissing = host == nil
        if let host { draft.host = host }
        draft.user = ThisMac.userName
        draft.port = "22"
        draft.accountOwner = "owner"
        remoteLogin = await ThisMac.remoteLogin()
    }

    @ViewBuilder
    private func field(_ title: String, _ key: TerminalDraft.Field, prompt: String, text: Binding<String>, numeric: Bool = false, identifier: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            LabeledContent(title) {
                TextField(title, text: text, prompt: BellTheme.prompt(verbatim: prompt))
                    .multilineTextAlignment(.trailing)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(numeric ? .numberPad : .asciiCapable)
                    .accessibilityIdentifier("terminal-field-\(identifier ?? title)")
            }
            if let problem = problems[key], attempted || !text.wrappedValue.isEmpty {
                Text(problem).font(.caption).foregroundStyle(BellTheme.danger)
            }
        }
    }

    private func save() async {
        attempted = true
        errorText = nil
        guard problems.isEmpty else { errorText = String(localized: "赤字の欄を直してください。"); return }
        saving = true
        defer { saving = false }
        do {
            let saved = try await store.saveTerminal(id: draft.terminalId, draft: draft)
            if initial == nil { store.attestThisMacOnce(saved) }
            dismiss()
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { errorText = TerminalErrorText.message(for: error, os: draft.os) }
    }
}

private struct HostKeyConfirmSheet: View {
    let terminal: Terminal
    let check: TerminalCheck?
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var fingerprint = ""
    @State private var saving = false
    @State private var errorText: String?
    @FocusState private var fieldFocused: Bool

    private var entered: String { fingerprint.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var problem: String? { HostKeyFingerprint.problem(fingerprint) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("つなぐ相手が本当に「\(terminal.terminalId)」かを、指紋で確かめます。その端末で次のコマンドを実行し、表示された「SHA256:」で始まる指紋を入れてください。")
                        .font(BellTheme.detailFont)
                    Text("ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub")
                        .font(.system(.footnote, design: .monospaced))
                        .textSelection(.enabled)
                } header: {
                    BellSectionHeader(String(localized: "確かめ方"))
                }
                if let reported = check?.reportedFingerprint {
                    Section(header: BellSectionHeader(String(localized: "サーバーが見た指紋"))) {
                        Text(reported).font(.system(.footnote, design: .monospaced)).textSelection(.enabled)
                        if problem == nil {
                            Label(entered == reported ? "入れた指紋と一致しています" : "入れた指紋と一致しません",
                                  systemImage: entered == reported ? "checkmark.circle.fill" : "xmark.octagon.fill")
                                .foregroundStyle(entered == reported ? BellTheme.mintText : BellTheme.danger)
                        }
                    }
                }
                Section {
                    TextField("SHA256:…", text: $fingerprint, prompt: BellTheme.prompt("SHA256:…"), axis: .vertical)
                        .font(.system(.body, design: .monospaced))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.asciiCapable)
                        .focused($fieldFocused)
                        .accessibilityIdentifier("host-key-fingerprint")
                    if !fingerprint.isEmpty, let problem { Text(problem).font(.caption).foregroundStyle(BellTheme.danger) }
                    if let errorText { Text(errorText).font(BellTheme.detailFont).foregroundStyle(BellTheme.danger) }
                } header: {
                    BellSectionHeader(String(localized: "端末で読んだ指紋"))
                } footer: { Group {
                    Text("BellTeamは端末の鍵をもう一度読み、入れた指紋と同じ時だけ信用し直します。違う時は何も変えません。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
                }
                if !terminal.sshKeyConfigured {
                    Section { SettingsBanner(message: String(localized: "先にSSH鍵を設定してください。鍵が無いと、BellTeamは端末のホスト鍵を読みに行けません。")) }
                }
            }
            .disabled(saving)
            .navigationTitle("ホスト鍵")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("キャンセル") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("信用する") { Task { await confirm() } }.fontWeight(.semibold)
                        .disabled(saving || problem != nil || !terminal.sshKeyConfigured)
                        .accessibilityIdentifier("trust-host-key")
                }
            }
        }
    }

    private func confirm() async {
        guard problem == nil else { return }
        fieldFocused = false // the keyboard must not hide the answer under the field
        saving = true
        defer { saving = false }
        errorText = nil
        do {
            try await store.confirmHostKey(id: terminal.terminalId, fingerprint: entered)
            dismiss()
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { errorText = TerminalErrorText.message(for: error) }
    }
}

/// Members C1: the terminal owns the workspace for every member assigned to it.
struct MemberTerminalSection: View {
    @Binding var terminalId: String
    let memberFieldsAvailable: Bool
    @EnvironmentObject private var store: AppStore

    private var savedMissing: Bool { !terminalId.isEmpty && store.terminals.terminal(terminalId) == nil }

    var body: some View {
        Section {
            switch store.terminals.state {
            case .notLoaded:
                ProgressView("端末の一覧を読み込んでいます…")
            case .unsupported:
                TerminalsCalmLine(text: unsupportedLine)
            case .failed(let message):
                Text(message).font(BellTheme.detailFont).foregroundStyle(BellTheme.danger)
                Button("もう一度読み込む") { Task { await store.refreshTerminals() } }
            case .supported(let list):
                if !memberFieldsAvailable {
                    TerminalsCalmLine(text: String(localized: "このBellTeamはまだメンバーの端末設定に対応していません"))
                } else {
                    Picker("動かす場所", selection: $terminalId) {
                        Text("このBellTeam").tag("")
                        ForEach(list) { Text("\($0.terminalId)（\($0.host)）").tag($0.terminalId) }
                        if savedMissing { Text("\(terminalId)（登録が見つかりません）").tag(terminalId) }
                    }
                    .accessibilityIdentifier("member-terminal-picker")
                    if savedMissing {
                        Text("保存されている端末「\(terminalId)」は登録にありません。別の端末を選ぶか、端末を登録し直してください。")
                            .font(.caption).foregroundStyle(BellTheme.warning)
                    }
                    NavigationLink { TerminalListPage(showsHeader: false) } label: {
                        Label("端末を管理", systemImage: "desktopcomputer")
                    }
                    .accessibilityIdentifier("manage-terminals")
                }
            }
        } header: {
            BellSectionHeader(String(localized: "端末"))
        }
    }
}

/// S6: pick a folder of the terminal on screen. Opens at the terminal user's home; reads write nothing.
struct TerminalFolderPickerSheet: View {
    let onChoose: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @StateObject private var model: TerminalFolderPickerModel

    init(terminalId: String, store: AppStore, onChoose: @escaping (String) -> Void) {
        self.onChoose = onChoose
        _model = StateObject(wrappedValue: TerminalFolderPickerModel(
            os: store.terminals.terminal(terminalId)?.os ?? TerminalOS.macos.rawValue,
            read: { try await store.terminalFolders(id: terminalId, path: $0) },
            make: { try await store.createTerminalFolder(id: terminalId, path: $0) }))
    }

    var body: some View {
        NavigationStack {
            Form {
                switch model.content {
                case .loading:
                    Section { ProgressView("読み込んでいます…").accessibilityIdentifier("folder-picker-loading") }
                case .unsupported:
                    Section {
                        Label(TerminalFolderPicker.unsupportedText, systemImage: "info.circle")
                            .font(BellTheme.detailFont).foregroundStyle(BellTheme.muted)
                            .accessibilityIdentifier("folder-picker-unsupported")
                    }
                case .failed(let text):
                    Section { retry(text) }
                case .listed(let folders):
                    listed(folders)
                }
            }
            .navigationTitle("フォルダを選ぶ")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("閉じる") { dismiss() }.accessibilityIdentifier("folder-picker-close") }
            }
            .task { await model.open(nil) }
        }
    }

    private func retry(_ text: String) -> some View {
        Group {
            Text(text).font(BellTheme.detailFont).foregroundStyle(BellTheme.danger).accessibilityIdentifier("folder-picker-reason")
            Button("もう一度") { Task { await model.reload() } }.accessibilityIdentifier("folder-picker-retry")
        }
    }

    @ViewBuilder
    private func listed(_ folders: TerminalFolders) -> some View {
        let path = folders.path ?? model.requested
        Section {
            Text(path ?? String(localized: "ホーム"))
                .font(.system(.footnote, design: .monospaced))
                .accessibilityIdentifier("folder-picker-path")
            if let parent = folders.parent {
                Button("上へ", systemImage: "arrow.up") { Task { await model.open(parent) } }
                    .accessibilityIdentifier("folder-picker-up")
            }
        } header: {
            BellSectionHeader(String(localized: "いまの場所"))
        }
        if let reason = folders.reason {
            Section { retry(TerminalFolderPicker.sentence(reason: reason, action: folders.action, os: model.os)) }
        } else if let path {
            Section {
                Button("このフォルダにする", systemImage: "checkmark.circle") { onChoose(path); dismiss() }
                    .accessibilityIdentifier("folder-picker-choose")
            }
            Section {
                if folders.entries.isEmpty {
                    Text(TerminalFolderPicker.emptyText).foregroundStyle(BellTheme.muted).accessibilityIdentifier("folder-picker-empty")
                }
                ForEach(folders.entries) { entry in
                    Button { Task { await model.open(entry.path) } } label: {
                        HStack { Label(entry.name, systemImage: "folder"); Spacer(); Image(systemName: "chevron.right").foregroundStyle(.tertiary) }
                    }
                    .accessibilityIdentifier("folder-row-\(entry.name)")
                }
                if folders.truncated {
                    Text(TerminalFolderPicker.truncatedText).font(.caption).foregroundStyle(BellTheme.muted)
                        .accessibilityIdentifier("folder-picker-truncated")
                }
            } header: {
                BellSectionHeader(String(localized: "フォルダ"))
            }
            Section {
                TextField("フォルダ名", text: $model.newName, prompt: BellTheme.prompt("フォルダ名"))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("folder-picker-new-name")
                Button("作る", systemImage: "folder.badge.plus") { Task { await model.createFolder() } }
                    .disabled(model.creating)
                    .accessibilityIdentifier("folder-picker-create")
                if let note = model.createNote {
                    Text(note).font(.caption).foregroundStyle(BellTheme.danger).accessibilityIdentifier("folder-picker-create-note")
                }
            } header: {
                BellSectionHeader(String(localized: "新しいフォルダ"))
            }
        }
    }
}
