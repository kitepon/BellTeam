import SwiftUI

struct HarnessAuthenticationList: View {
    @EnvironmentObject private var store: AppStore
    @State private var harnesses: [HarnessAuthenticationOption] = []
    @Binding var accounts: [HarnessAccounts]
    @State private var accountReadSequence = 0
    @State private var accountsError: String?
    @State private var accountsFailures = 0
    @State private var loading = true
    @State private var errorText: String?
    @State private var loadFailures = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 13) {
            ForEach(harnesses) { harness in
                let account = accounts.first { $0.harness == harness.id }
                if harness.id == "claude", let account {
                    ClaudeAccountsCard(harness: harness, accounts: account, api: store.api, reloadAccounts: loadAccounts)
                } else {
                    HarnessAuthenticationRow(harness: harness, api: store.api)
                    ForEach(account?.slots ?? []) { slot in
                        AccountLimitResetControl(harness: harness, slot: slot, accountName: harness.name, reloadAccounts: loadAccounts)
                    }
                }
                if harness.id == "claude", let accountsError {
                    Text(accountsError).font(.footnote).foregroundStyle(BellTheme.warning)
                        .accessibilityIdentifier("accounts-error")
                }
            }
            if loading { ProgressView("AIの種類を確認しています。") }
            if let errorText {
                Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger)
                Button("一覧を更新") { Task { await load() } }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20).bellCard()
        .task { await load() }
        // アカウントの登録・上限の変化はSSEのsettingsで届く。
        .onChange(of: store.eventRevision) { _, _ in Task { await loadAccounts() } }
        // 読めない時は理由を出したまま、2・4・8…秒（上限60秒）で読み直し続ける。手動の「一覧を更新」は待たずに読む。
        .task(id: loadFailures) {
            guard loadFailures > 0 else { return }
            try? await Task.sleep(for: .seconds(min(30, 1 << min(loadFailures, 5))))
            if !Task.isCancelled { await load() }
        }
        .task(id: accountsFailures) {
            guard accountsFailures > 0 else { return }
            try? await Task.sleep(for: .seconds(min(60, 1 << min(accountsFailures, 6))))
            if !Task.isCancelled { await loadAccounts() }
        }
    }

    private func loadAccounts() async {
        accountReadSequence += 1
        let sequence = accountReadSequence
        let path = HarnessAccountsResponse.exactPath
        do {
            let response: HarnessAccountsResponse = try await store.api.get(path)
            guard sequence == accountReadSequence else { return }
            accounts = response.harnesses
            accountsError = nil
            accountsFailures = 0
        } catch is CancellationError {
        } catch BellAPIError.httpStatus(404, _, _) {
            // 404は旧本体。2アカウントが無いので従来の1行。
            guard sequence == accountReadSequence else { return }
            accounts = []
            accountsError = nil
            accountsFailures = 0
        } catch let error where BellAPIError.isAuthenticationError(error) {
            guard sequence == accountReadSequence else { return }
            store.requireLogin(for: error)
        } catch {
            guard sequence == accountReadSequence else { return }
            // 前に読めた行は残す。まだ無ければ従来の1行（1stのログイン）だけを出す。
            accountsError = String(localized: "1つ目・2つ目のアカウントの状態を読めませんでした（\(BellAPIError.operationFailureMessage(error))）。読み直しています…")
            accountsFailures += 1
            store.api.diagnostics.report(error, path: path, method: "GET", observation: .read(error, retainedData: !accounts.isEmpty))
        }
    }

    private func load() async {
        await loadAccounts()
        loading = true
        errorText = nil
        defer { loading = false }
        do {
            let response: HarnessAuthenticationsResponse = try await store.api.get("/api/harness-auth")
            harnesses = response.harnesses
            loadFailures = 0
        } catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            errorText = error.localizedDescription
            loadFailures += 1
            store.api.diagnostics.report(error, path: "/api/harness-auth", method: "GET", observation: .read(error, retainedData: !harnesses.isEmpty))
        }
    }
}

/// 一覧の1行。状態は`AuthenticationBadge`がサーバーの公式認証の状態から決める。
private struct HarnessAuthenticationRow: View {
    @EnvironmentObject private var store: AppStore
    let harness: HarnessAuthenticationOption
    @StateObject private var install: HarnessInstallFlow

    init(harness: HarnessAuthenticationOption, api: BellAPI) {
        self.harness = harness
        _install = StateObject(wrappedValue: HarnessInstallFlow(harness: harness.id, api: api, install: harness.install))
    }

    var body: some View {
        if let login = harness.login { loginRow(login) } else { navigableRow }
    }

    /// gemini-web: state inline from the list, no CLI and no login screen (the login is the Owner's in the browser pane).
    private func loginRow(_ login: HarnessLogin) -> some View {
        let progress = AuthenticationProgress(login: login)
        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(harness.name).foregroundStyle(BellTheme.ink)
                    Text(harness.usageText).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                }
                Spacer()
                BellBadge(text: progress.badge, tone: progress.tone).accessibilityIdentifier("harness-auth-state-\(harness.id)")
            }.padding(.vertical, 6)
            if let notice = login.notice, !notice.isEmpty { Text(notice).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("harness-auth-\(harness.id)")
    }

    private var navigableRow: some View {
        VStack(alignment: .leading, spacing: 4) {
            SettingsNavLink(title: harness.name) {
                HarnessAuthenticationView(harness: harness, api: store.api)
            } label: {
                HStack(spacing: 10) {
                    VStack(alignment: .leading, spacing: 3) {
                        Text(harness.name).foregroundStyle(BellTheme.ink).fixedSize()
                        Text(harness.usageText).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                    }
                    Spacer()
                    AuthenticationBadge(harness: harness, slot: nil, signedOut: false, install: install.install)
                }.padding(.vertical, 6)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("harness-auth-\(harness.id)")
            CLIInstallSection(flow: install)
        }
    }
}

/// 行の札とボタン。開いた時とSSEの変化で読み、進行中（途中・コード待ち・確認中）の間はactiveなら3秒ごとに読み直す。
/// 読めない時は未認証と書かない。読むだけで認証を始めない。
private struct AuthenticationBadge: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase
    let harness: HarnessAuthenticationOption
    /// Claudeのアカウント行は"1st"/"2nd"、他のAIはnil。1stは従来どおりslotを付けずに読む。
    let slot: String?
    let signedOut: Bool
    /// The AI's install state from the row; while the CLI is missing the login is not read (the server refuses it).
    var install: CLIInstall?
    @State private var auth: SetupAuthentication?
    @State private var loaded = false
    @State private var loadFailures = 0

    private var progress: AuthenticationProgress { AuthenticationProgress(auth, install: install, loaded: loaded, signedOut: signedOut) }
    private var polling: Bool { scenePhase == .active && progress.inProgress }
    private var identifier: String { slot.map { "\(harness.id)-\($0)" } ?? harness.id }

    var body: some View {
        // The badge moves above the button when the row has no room, so the AI's name is never split.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) { badgeAndAction }
            VStack(alignment: .trailing, spacing: 6) { badgeAndAction }
        }
        .task { await load() }
        .task(id: loadFailures) {
            guard loadFailures > 0 else { return }
            try? await Task.sleep(for: .seconds(min(30, 1 << min(loadFailures, 5))))
            if !Task.isCancelled { await load() }
        }
        .onChange(of: store.eventRevision) { _, _ in Task { await load() } }
        .onChange(of: install) { _, _ in Task { await load() } }
        .task(id: polling) {
            while polling && !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                if polling && !Task.isCancelled { await load() }
            }
        }
    }

    @ViewBuilder private var badgeAndAction: some View {
        BellBadge(text: progress.badge, tone: progress.tone)
            .accessibilityIdentifier("harness-auth-state-\(identifier)")
        // 主ボタンは、利用者の操作が要る段階（ログインが必要・失敗・途中）だけ。使える行は控えめな矢印だけ。
        if let action = progress.action {
            Text(action)
                .font(.subheadline.weight(.semibold)).foregroundStyle(.white).lineLimit(1).fixedSize()
                .padding(.horizontal, 12).padding(.vertical, 7)
                .background(BellTheme.violet, in: Capsule())
        } else {
            Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(BellTheme.muted)
                .accessibilityHidden(true)
        }
    }

    private func load() async {
        if install?.isMissing == true { auth = nil; loaded = true; return }
        let path = "/api/harness-auth/\(harness.id)" + (slot == "2nd" ? "?slot=2nd" : "")
        do {
            let response: HarnessAuthenticationResponse = try await store.api.get(path)
            auth = response.auth
            loaded = true
            loadFailures = 0
        } catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            auth = nil
            loaded = true
            loadFailures += 1
            store.api.diagnostics.report(error, path: "/api/harness-auth", method: "GET", observation: .read(error, retainedData: false))
        }
    }
}

/// The login screen opened from an 要対応 row: the AI's option and its account line come from what the home read.
struct HarnessAuthenticationDestination: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var home: SettingsHomeState
    let harnessID: String
    let slot: String?

    var body: some View {
        if let option = home.harnessOptions[harnessID] {
            let entry = home.aiEntries?.first { $0.harnessID == harnessID && $0.slot == slot }
            HarnessAuthenticationView(harness: option, api: store.api, slot: slot, title: entry?.name,
                                      accountLabel: entry?.accountLabel, limitLine: entry?.limitLine, signedOut: entry?.signedOut ?? false)
        } else {
            ProgressView()
        }
    }
}

/// One card, top to bottom: the account, its badge and one sentence, then only the controls of the current stage.
/// The result of a press shows on the pressed button, and a failure right under it.
@MainActor
struct HarnessAuthenticationView: View {
    private enum Acting { case start, refresh, cancel, remove }

    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var flow: HarnessAuthenticationFlow
    @StateObject private var installFlow: HarnessInstallFlow
    @State private var input = ""
    @State private var confirming = false
    @State private var confirmingRemoval = false
    @State private var errorText: String?
    @State private var acting: Acting?
    @State private var readFailures = 0
    /// A press changed the login here: the list's older "signed out" mark no longer applies to this screen.
    @State private var acted = false
    private let title: String
    private let accountLabel: String?
    private let limitLine: String?
    private let signedOut: Bool

    init(harness: HarnessAuthenticationOption, api: BellAPI, slot: String? = nil, terminalId: String? = nil, title: String? = nil,
         accountLabel: String? = nil, limitLine: String? = nil, signedOut: Bool = false) {
        _flow = StateObject(wrappedValue: HarnessAuthenticationFlow(harness: harness, api: api, slot: slot, terminalId: terminalId))
        _installFlow = StateObject(wrappedValue: HarnessInstallFlow(harness: harness.id, api: api, install: harness.install))
        self.title = title ?? harness.name
        self.accountLabel = accountLabel
        self.limitLine = limitLine
        self.signedOut = signedOut
    }

    private var progress: AuthenticationProgress {
        if let install = installFlow.install, install.isMissing { return .notInstalled(install) }
        return flow.auth == nil && errorText != nil ? .unknown
            : AuthenticationProgress(flow.auth, install: installFlow.install, loaded: flow.auth != nil, signedOut: signedOut && !acted, sending: flow.sendingCode)
    }

    private var missing: Bool { if case .notInstalled = progress { true } else { false } }

    // 段階と同じ判定で読み直す（status=waitingでもstage=failedは失敗で、読み直さない）。
    private var polling: Bool { scenePhase == .active && progress.inProgress && errorText == nil && !flow.busy }

    var body: some View {
        Form {
            // Always present, also while the state is still being read: the account, its badge and one sentence.
            Section {
                SettingsSubHeader(symbol: SettingsPage.ai.symbol, tint: SettingsPage.ai.tint, title: title, line: accountLabel) {
                    BellBadge(text: progress.badge, tone: progress.tone)
                }
            }
            .listRowBackground(Color.clear)
            // The CLI is missing: the server's sentence and its button below stand in for the login, which cannot run.
            if !missing {
            Section {
                VStack(alignment: .leading, spacing: 12) {
                    if let limitLine {
                        Label(limitLine, systemImage: "exclamationmark.triangle.fill").font(BellTheme.detailFont).foregroundStyle(BellTheme.warning)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    // OpenCode's wait line would ask for a code; the server's note below says what to paste.
                    if !(flow.harness.id == "opencode" && progress == .waitingCode) {
                        Text(progress.detail).foregroundStyle(progress.tone == .green ? BellTheme.ink : progress.tint)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("harness-auth-status")
                    }
                    if progress == .done {
                        // 認証済みの画面で「いつ使うのか」を一文で。押す理由が無い時に押させない。
                        Label(flow.slot == nil && flow.harness.id != "claude" ? "\(flow.harness.usageText)。メンバーが認証の誤りで止まった時や、別のアカウントに替える時に認証し直します。"
                              : "メンバーが認証の誤りで止まった時や、別のアカウントに替える時に認証し直します。", systemImage: "info.circle")
                            .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    controls
                }
                .padding(.vertical, 4)
                .disabled(flow.busy)
            }
            }
            if installFlow.install != nil {
                Section(header: BellSectionHeader(String(localized: "インストール"))) { CLIInstallSection(flow: installFlow).padding(.vertical, 4) }
            }
        }
        .navigationTitle(title)
        .settingsSubPage()
        .alert(flow.startTerms == nil ? String(localized: "AIの認証をやり直しますか？") : String(localized: "データの扱いを確かめてください"), isPresented: $confirming) {
            Button("始めない", role: .cancel) { }
            if flow.startTerms == nil {
                Button("今の認証を手放して始める", role: .destructive) { run(.start) { try await flow.start() } }
            } else {
                Button("同意して始める") { run(.start) { try await flow.start(termsShown: true) } }
            }
        } message: {
            Text([flow.needsStartConfirmation ? flow.startWarning : nil, flow.startTerms].compactMap { $0 }.joined(separator: "\n\n"))
        }
        .alert("認証を削除しますか？", isPresented: $confirmingRemoval) {
            Button("削除しない", role: .cancel) { }
            Button("認証を削除", role: .destructive) { run(.remove) { try await flow.remove() } }
        } message: {
            let removal = String(localized: "\(title)の保存された認証を削除します。認証し直すまで、このAIは使えません。")
            Text(flow.harness.id == "claude" ? removal + String(localized: "動いているメンバーは、再起動するまで今の認証で動き続けます。") : removal)
        }
        .task { if installFlow.install?.isMissing != true { await perform(method: "GET") { try await flow.refresh() } } }
        .task(id: readFailures) {
            guard readFailures > 0, installFlow.install?.isMissing != true else { return }
            try? await Task.sleep(for: .seconds(min(30, 1 << min(readFailures, 5))))
            if !Task.isCancelled { await perform(method: "GET") { try await flow.refresh() } }
        }
        // The press ended and the CLI is there: the login can be read now.
        .onChange(of: installFlow.install) { old, next in
            if old?.isMissing == true, next?.isMissing == false { Task { await perform(method: "GET") { try await flow.refresh() } } }
        }
        .task(id: polling) {
            while polling && !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(flow.auth?.terminal?.alive == true ? 1 : 3)) }
                catch is CancellationError { return }
                catch { errorText = error.localizedDescription; return }
                if polling && !Task.isCancelled { await perform(method: "GET") { try await flow.poll() } }
            }
        }
        // Keyed on the guidance, not the whole snapshot: a live screen changes every second and would erase the typed code.
        .onChange(of: flow.auth?.authUi) { _, _ in input = "" }
        .onDisappear {
            input = ""
            // A remote login left open would keep the terminal's official-login session; the server frees it on cancel.
            if flow.terminalId != nil, flow.sessionOpen, !flow.busy { let flow = flow; Task { try? await flow.cancel() } }
        }
    }

    /// Only what the current stage needs. 状態を更新 is for an unreadable or failed state, or after a press that failed.
    @ViewBuilder private var controls: some View {
        let blocked = flow.needsRefresh || errorText != nil
        switch progress {
        case .checking:
            ProgressView()
        case .notInstalled:
            EmptyView()
        case .unknown:
            refreshButton
            errorLine
        case .needsLogin:
            startButton(String(localized: "認証する"), blocked: blocked)
            errorLine
            // 失敗の後は開始ボタンが止まるので、読み直す出口を同じ所に出す。
            if blocked { refreshButton }
        case .failed:
            startButton(String(localized: "認証し直す"), blocked: blocked)
            refreshButton
            errorLine
        case .waitingSite, .waitingCode, .sendingCode, .inTerminal, .confirming:
            if let auth = flow.auth {
                AuthenticationInstructions(auth: auth, code: $input, busy: flow.busy || blocked,
                                           showsServerText: false,
                                           note: flow.harness.id == "opencode" ? auth.authUi?.message ?? auth.message : nil, sending: flow.sendingCode, onRespond: { response, ui in
                    run { try await flow.respond(response, for: ui) }
                }, onTerminal: { text, submit, key in
                    Task { await perform { try await flow.sendTerminal(text: text, submit: submit, key: key) } }
                })
            }
            errorLine
            if blocked { refreshButton }
            cancelButton(blocked: blocked)
        case .done:
            if flow.harness.canStart(flow.auth) {
                startButton(String(localized: "認証し直す"), blocked: blocked, quiet: true)
            } else {
                Text(flow.startWarning.flatMap { $0.isEmpty ? nil : $0 } ?? String(localized: "このAIは認証済みの間は入り直せません。"))
                    .foregroundStyle(BellTheme.muted)
                    .accessibilityIdentifier("harness-auth-unavailable")
            }
            // The server says whether this login can be removed (an older server: not on a remote terminal).
            if flow.canRemove {
                Button(acting == .remove ? "削除しています…" : "認証を削除", role: .destructive) { confirmingRemoval = true }
                    .buttonStyle(.borderless)
                    .disabled(blocked)
                    .accessibilityIdentifier("harness-auth-remove")
            }
            errorLine
            if blocked { refreshButton }
        }
    }

    @ViewBuilder private func startButton(_ title: String, blocked: Bool, quiet: Bool = false) -> some View {
        if flow.harness.canStart(flow.auth) {
            let label = acting == .start ? String(localized: "始めています…") : title
            let press = {
                input = ""
                if flow.needsStartConfirmation || flow.startTerms != nil { confirming = true }
                else { run(.start) { try await flow.start() } }
            }
            if quiet {
                Button(label, action: press)
                    .buttonStyle(.borderless)
                    .disabled(blocked)
                    .accessibilityIdentifier("harness-auth-start")
            } else {
                Button(action: press) { Text(label).frame(maxWidth: .infinity) }
                    .buttonStyle(.bellPrimary)
                    .disabled(blocked)
                    .accessibilityIdentifier("harness-auth-start")
            }
        }
    }

    private var refreshButton: some View {
        Button(acting == .refresh ? "更新しています…" : "状態を更新") { run(.refresh, method: "GET") { try await flow.refresh() } }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("harness-auth-refresh")
    }

    private func cancelButton(blocked: Bool) -> some View {
        Group {
            if flow.sessionOpen {
                Button(acting == .cancel ? "やめています…" : "やめる") { run(.cancel) { try await flow.cancel() } }
                    .buttonStyle(.bordered)
                    .disabled(blocked)
                    .accessibilityIdentifier("harness-auth-cancel")
            }
        }
    }

    @ViewBuilder private var errorLine: some View {
        if let errorText {
            Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("harness-auth-error")
        }
    }

    private func run(_ action: Acting? = nil, method: String = "POST", _ work: @escaping () async throws -> Void) {
        input = ""
        if method == "POST" { acted = true }
        Task {
            acting = action
            await perform(method: method, work)
            acting = nil
        }
    }

    private func perform(method: String = "POST", _ action: () async throws -> Void) async {
        errorText = nil
        do { try await action(); if method == "GET" { readFailures = 0 } }
        catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            if method == "GET" { readFailures += 1 }
            errorText = method == "GET" ? error.localizedDescription : BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/harness-auth", method: method, observation: method == "GET" ? .read(error, retainedData: flow.auth != nil) : .secretWrite)
        }
    }
}

/// 上限中のアカウント1つ分の「リセットを反映」。確認画面で固定した scope / limitId を一度だけ送り、一覧を読み直す。
private struct AccountLimitResetControl: View {
    private struct Confirmation {
        let request: AccountLimitResetRequest
        let limits: [AccountLimit]
        let server: URL?
        let sessionID: String?
    }

    @EnvironmentObject private var store: AppStore
    let harness: HarnessAuthenticationOption
    let slot: AccountSlot
    let accountName: String
    let reloadAccounts: () async -> Void
    @State private var confirmation: Confirmation?
    @StateObject private var machine = StateMachineRunner("account-limit-reset.machine.json")
    @State private var notice: String?
    private var resetting: Bool { machine.isIn("resetting") }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(slot.limits, id: \.scope) { limit in
                Text(AccountText.scopedLimit(limit))
                    .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.warning)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("\(harness.id)-limit-\(slot.slot)-\(limit.scope)")
            }
            if !machine.isIn("unavailable"), let request = AccountLimitResetRequest(harness: harness.id, slot: slot) {
                Button(resetting ? "反映しています…" : "リセットを反映") {
                    confirmation = Confirmation(request: request, limits: slot.limits, server: store.serverURL, sessionID: store.sessionID)
                    machine.take("ASK")
                }
                .buttonStyle(.bordered)
                .disabled(resetting)
                .accessibilityIdentifier("\(harness.id)-limit-reset-\(slot.slot)")
            }
            if let notice {
                Text(notice).font(.footnote).foregroundStyle(BellTheme.muted)
                    .accessibilityIdentifier("\(harness.id)-limit-reset-result-\(slot.slot)")
            }
        }
        .alert("\(harness.name) のリセットを反映しますか？",
               isPresented: Binding(get: { machine.isIn("confirming") }, set: { if !$0 { machine.take("CANCEL") } }),
               presenting: confirmation) { selection in
            Button("リセットを反映") {
                guard isCurrent(selection), machine.take("CONFIRM") else { return }
                Task { await reset(selection) }
            }
            Button("やめる", role: .cancel) {}
        } message: { selection in
            let limits = selection.limits.map { AccountText.scopedLimit($0) }.joined(separator: "\n")
            Text("\(accountName)\n\(limits)\n\(harness.name) でリセット済みの利用制限を BellTeam に反映します。")
        }
    }

    private func isCurrent(_ selection: Confirmation) -> Bool {
        guard case .ready = store.phase else { return false }
        return store.serverURL == selection.server && store.sessionID == selection.sessionID
    }

    private func reset(_ selection: Confirmation) async {
        defer { machine.take("DONE") }
        guard isCurrent(selection) else { return }
        notice = nil
        do {
            let result = try await store.api.resetAccountLimits(selection.request)
            guard isCurrent(selection) else { return }
            let count = result.clearedScopes.count
            let summary = count == 0 ? String(localized: "解除された制限はありません。")
                : String(localized: "\(count) 件の利用制限を解除しました。")
            let remaining = result.limits.map { AccountText.scopedLimit($0) }.joined(separator: String(localized: "・"))
            notice = remaining.isEmpty ? summary : summary + " " + String(localized: "反映後に残った制限：\(remaining)")
            await reloadAccounts()
        } catch is CancellationError {
        } catch {
            guard isCurrent(selection) else { return }
            switch error {
            case BellAPIError.httpStatus(404, _, _):
                machine.take("UNSUPPORTED")
                notice = String(localized: "接続先は利用制限のリセット反映に対応していません。")
            case _ where BellAPIError.isAuthenticationError(error):
                store.requireLogin(for: error)
            default:
                notice = BellAPIError.operationFailureMessage(error)
                if BellAPIError.operationResultUnconfirmed(error) { await reloadAccounts() }
            }
        }
    }
}

/// Claudeの1st/2ndアカウント。行ごとのログイン・上限・使用中のメンバーと、両方上限の帯。
/// 使い分けの切替は無い（Owner裁定 2026-11-09）。1stが上限のモデルだけ2ndで動き、解除で1stへ戻る。
private struct ClaudeAccountsCard: View {
    @EnvironmentObject private var store: AppStore
    let harness: HarnessAuthenticationOption
    let accounts: HarnessAccounts
    let reloadAccounts: () async -> Void
    @StateObject private var install: HarnessInstallFlow

    init(harness: HarnessAuthenticationOption, accounts: HarnessAccounts, api: BellAPI,
         reloadAccounts: @escaping () async -> Void) {
        self.harness = harness
        self.accounts = accounts
        self.reloadAccounts = reloadAccounts
        _install = StateObject(wrappedValue: HarnessInstallFlow(harness: harness.id, api: api, install: harness.install))
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(harness.name).foregroundStyle(BellTheme.ink)
                Spacer()
                Text(harness.usageText).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
            }
            CLIInstallSection(flow: install)
            ForEach(accounts.allLimited ?? [], id: \.scope) { scope in
                Label(AccountText.bothLimited(scope), systemImage: "exclamationmark.triangle.fill")
                    .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.warning)
                    .accessibilityIdentifier("accounts-both-limited")
            }
            ForEach(accounts.slots) { slot in
                VStack(alignment: .leading, spacing: 4) {
                    SettingsNavLink(title: "\(harness.name) \(AccountText.slotName(slot.slot))") {
                        HarnessAuthenticationView(harness: harness, api: store.api, slot: slot.slot == "1st" ? nil : slot.slot,
                                                  title: "\(harness.name) \(AccountText.slotName(slot.slot))", accountLabel: slot.label,
                                                  limitLine: accounts.limitLine(for: slot), signedOut: slot.signedOutAt != nil)
                    } label: { row(slot) }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("harness-auth-claude-\(slot.slot)")
                    AccountLimitResetControl(harness: harness, slot: slot, accountName: accountName(slot), reloadAccounts: reloadAccounts)
                }
            }
        }
        .padding(.vertical, 6)
    }

    private func accountName(_ slot: AccountSlot) -> String {
        let name = AccountText.slotName(slot.slot)
        return slot.label.map { name + String(localized: "・") + $0 } ?? name
    }

    private func row(_ slot: AccountSlot) -> some View {
        HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 3) {
                // 名前はAIの種類の行と同じ大きさ（Macで説明文より小さくならない）。
                Text(AccountText.slotName(slot.slot)).fontWeight(.semibold).foregroundStyle(BellTheme.ink)
                if let label = slot.label {
                    Text(label).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                }
                // 数はBot項目のaccountから（見出しの人数と1つ目・2つ目の和が一致する）。旧本体は従来のseats。
                if let users = AccountText.slotUsers(store.bots.map(\.account), harness: harness.id, slot: slot.slot) {
                    Text(AccountText.slotUsersLine(users)).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                        .accessibilityIdentifier("harness-auth-claude-\(slot.slot)-users")
                } else if !slot.seats.isEmpty {
                    Text(AccountText.seats(slot.seats)).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                }
            }
            Spacer()
            // 他のAIの行と同じ札。loggedInでなく、そのslotの公式認証の状態から決める（コード待ちを認証済みと見せない）。
            AuthenticationBadge(harness: harness, slot: slot.slot, signedOut: slot.signedOutAt != nil, install: install.install)
        }
        .padding(.vertical, 4)
    }
}
