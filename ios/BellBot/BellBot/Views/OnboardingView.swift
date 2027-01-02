import SwiftUI

struct OnboardingView: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var input = ""
    @State private var busy = false
    @State private var errorText: String?
    @State private var selecting: String?
    @State private var confirmingAntigravity: String?
    @State private var openCodeKey = ""
    @State private var showingOpenCodeTerms = false

    var body: some View {
        ZStack {
            BellBackground()
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    Text("BellTeamを始める")
                        .font(.system(size: 34, weight: .bold, design: .rounded))
                        .foregroundStyle(BellTheme.ink)
                    if let setup = store.setup {
                        if let notice = setup.harnessNotice {
                            Text(notice).font(.footnote).foregroundStyle(BellTheme.warning)
                        }
                        if setup.phase == "select_harness" {
                            Text("最初に使うAIを1つ選んで公式サイトでログインします。ほかのAIも、あとから設定でいつでも追加できます。")
                                .foregroundStyle(BellTheme.muted)
                            ForEach(setup.harnesses) { harness in harnessCard(harness) }
                        } else {
                            let name = setup.harnesses.first { $0.id == setup.harness }?.name ?? String(localized: "公式認証")
                            HStack {
                                Text("\(name) の公式ログイン").font(.title2.bold()).foregroundStyle(BellTheme.ink)
                                Spacer()
                                Menu("別のAIに変更") {
                                    ForEach(setup.harnesses) { harness in
                                        Button(harness.name) { choose(harness.id) }
                                    }
                                }.disabled(busy || store.setupAuthNeedsRefresh || errorText != nil)
                            }
                            if let install = setup.install, install.isMissing || install.busy {
                                // a451: the AI is not there yet. The server's sentence and its button come before any login.
                                VStack(alignment: .leading, spacing: 12) {
                                    Text(install.message).foregroundStyle(install.isMissing ? BellTheme.warning : BellTheme.muted)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .accessibilityIdentifier("setup-install-message")
                                    if install.busy { ProgressView().controlSize(.small) }
                                    if install.canPress {
                                        Button { perform { try await store.installSetupHarness() } } label: { Text(install.buttonTitle).frame(maxWidth: .infinity) }
                                            .buttonStyle(.bellPrimary)
                                            .disabled(busy)
                                            .accessibilityIdentifier("setup-install")
                                    }
                                }
                                .padding(18).frame(maxWidth: .infinity, alignment: .leading).bellCard()
                            } else if let auth = setup.auth, auth.status == .authenticated {
                                VStack(alignment: .leading, spacing: 12) {
                                    Label("ログインが完了しました", systemImage: "checkmark.circle.fill").font(.headline).foregroundStyle(BellTheme.success)
                                    Text("案内役との会話を始めて、最初のAIチームを作れます。").foregroundStyle(BellTheme.muted)
                                    Button { perform { try await store.startGuide() } } label: { Text("案内役との会話を始める").frame(maxWidth: .infinity) }
                                        .buttonStyle(.bellPrimary)
                                        .disabled(busy || store.setupAuthNeedsRefresh || errorText != nil)
                                        .accessibilityIdentifier("setup-start-guide")
                                }
                                .padding(18).frame(maxWidth: .infinity, alignment: .leading).bellCard()
                            } else if let auth = setup.auth, let terms = setup.startTerms, Self.showsOpenCodeWays(auth) {
                                openCodeWays(auth, terms: terms)
                            } else if let auth = setup.auth {
                                if auth.status == .failed || auth.authUi == nil {
                                    Text(authenticationText(auth)).foregroundStyle(BellTheme.muted)
                                }
                                // OpenCode's sign-in hands back a page address: the server's note says what to paste.
                                AuthenticationInstructions(auth: auth, code: $input,
                                                           busy: busy || store.setupAuthNeedsRefresh || errorText != nil,
                                                           showsServerText: setup.harness != "opencode",
                                                           note: setup.harness == "opencode" ? auth.message : nil, onRespond: { response, ui in
                                    input = ""
                                    perform { try await store.submitAuthResponse(response, for: ui) }
                                }, onTerminal: { text, submit, key in
                                    // Not through perform(): that raises busy, which would disable the screen's field on every key.
                                    Task {
                                        do { try await store.submitTerminalInput(text: text, submit: submit, key: key) }
                                        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
                                        catch { errorText = BellAPIError.operationFailureMessage(error) }
                                    }
                                })
                            }
                            Button("認証の状態を更新") { perform(method: "GET") { try await store.refreshSetup(explicit: true) } }.disabled(busy)
                        }
                    }
                    if busy && selecting == nil { ProgressView() }
                    if let errorText { Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger) }
                    Button("接続先を変更") { Task { await store.changeServer() } }.disabled(busy)
                }.padding(28).frame(maxWidth: 560)
            }
        }
        .task(id: Self.pollsAuthentication(store.setup?.auth)) {
            while Self.pollsAuthentication(store.setup?.auth), errorText == nil, !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(store.setup?.auth?.terminal?.alive == true ? 1 : 3))
                    guard scenePhase == .active, !busy else { continue }
                    try await store.refreshSetup()
                } catch is CancellationError { return }
                catch {
                    errorText = error.localizedDescription
                    store.api.diagnostics.report(error, path: "/api/setup", method: "GET", observation: .read(error, retainedData: store.setup != nil))
                    return
                }
            }
        }
        // a451: while an installer runs, read the snapshot until it ends (the server then starts the login).
        .task(id: store.setup?.install?.needsPolling) {
            while store.setup?.install?.needsPolling == true, errorText == nil, !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(3))
                    guard scenePhase == .active, !busy else { continue }
                    try await store.refreshSetup()
                } catch is CancellationError { return }
                catch {
                    errorText = error.localizedDescription
                    store.api.diagnostics.report(error, path: "/api/setup", method: "GET", observation: .read(error, retainedData: store.setup != nil))
                    return
                }
            }
        }
        // Keyed on the guidance: a live screen changes every second and would erase the typed code.
        .onChange(of: store.setup?.auth?.authUi) { _, _ in input = "" }
        .alert("Antigravity用のGoogleアカウントを確認してください", isPresented: Binding(get: { confirmingAntigravity != nil }, set: { if !$0 { confirmingAntigravity = nil } })) {
            Button("続ける") { if let id = confirmingAntigravity { choose(id) } }
            Button("キャンセル", role: .cancel) {}
        } message: {
            Text("普段お使いのGoogleアカウントと分け、Antigravity専用のGoogleアカウントでログインすることをおすすめします。このまま進みますか？")
        }
    }

    private func harnessCard(_ harness: HarnessOption) -> some View {
        let active = selecting == harness.id
        return Button {
            if harness.id == "antigravity" { confirmingAntigravity = harness.id } else { choose(harness.id) }
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(harness.name).font(.headline).foregroundStyle(BellTheme.ink)
                    if let cue = Self.cue(harness.id) { Text(cue).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted) }
                    if active {
                        Text(harness.install?.isMissing == true ? "公式ツールを準備しています…（初回は20〜30秒ほどかかります）" : "公式ログイン画面を準備しています…")
                            .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.violet)
                    }
                }
                .multilineTextAlignment(.leading)
                Spacer()
                if active { ProgressView() } else { Image(systemName: "chevron.right").foregroundStyle(BellTheme.ink) }
            }
            .padding(22).bellCard()
            .overlay { if active { RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(BellTheme.violet, lineWidth: 1.5) } }
            .contentShape(Rectangle())
        }
        // Plain: a default-style button gets a gray push-button bezel on the Mac and tints the card's text.
        .buttonStyle(.plain)
        .opacity(selecting == nil || active ? 1 : 0.45)
        .disabled(busy)
    }

    private static func cue(_ id: String) -> LocalizedStringKey? {
        switch id {
        case "claude": "Claude Code（Claude Pro / Max または Anthropic API）"
        case "codex": "OpenAI Codex（ChatGPT Plus / Pro または OpenAI API）"
        case "grok": "xAI Grok CLI（xAI アカウントまたは API）"
        case "cursor": "Cursor CLI（Cursor アカウント）"
        case "antigravity": "Google Antigravity（AI専用のGoogleアカウントを推奨）"
        case "opencode": "OpenCode（Google AI Ultraのお試し、またはGemini APIキー）"
        default: nil
        }
    }

    static func showsOpenCodeWays(_ auth: SetupAuthentication) -> Bool {
        switch AuthenticationProgress(auth) {
        case .needsLogin, .failed: true
        default: false
        }
    }

    static func pollsAuthentication(_ auth: SetupAuthentication?) -> Bool {
        AuthenticationProgress(auth).inProgress
    }

    /// opencode, not signed in yet: the API key, or the trial's sign-in after its data terms. On a failure the reason stays above.
    private func openCodeWays(_ auth: SetupAuthentication, terms: String) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if case .failed(let reason) = AuthenticationProgress(auth) {
                Text(reason ?? authenticationText(auth)).foregroundStyle(BellTheme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
            VStack(alignment: .leading, spacing: 10) {
                Text("Gemini APIキーを使う").font(.headline).foregroundStyle(BellTheme.ink)
                SecureField("Gemini APIキー", text: $openCodeKey)
                    .textFieldStyle(.roundedBorder)
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .accessibilityIdentifier("setup-opencode-key")
                Button {
                    let key = openCodeKey
                    openCodeKey = ""
                    perform { try await store.saveSetupOpenCodeKey(key) }
                } label: { Text("キーを保存する").frame(maxWidth: .infinity) }
                    .buttonStyle(.bellPrimary)
                    .disabled(busy || openCodeKey.isEmpty)
                    .accessibilityIdentifier("setup-opencode-key-save")
            }
            .padding(18).frame(maxWidth: .infinity, alignment: .leading).bellCard()
            VStack(alignment: .leading, spacing: 10) {
                Text("Google AI Ultraのお試しを使う").font(.headline).foregroundStyle(BellTheme.ink)
                Button { showingOpenCodeTerms = true } label: { Text("同意して始める").frame(maxWidth: .infinity) }
                    .buttonStyle(.bellPrimary)
                    .disabled(busy)
                    .accessibilityIdentifier("setup-opencode-agree")
            }
            .padding(18).frame(maxWidth: .infinity, alignment: .leading).bellCard()
            .alert("お試しの利用条件", isPresented: $showingOpenCodeTerms) {
                Button("同意して始める") { perform { try await store.startSetupAuthAfterTerms() } }
                Button("キャンセル", role: .cancel) {}
            } message: {
                Text(terms)
            }
        }
    }

    private func choose(_ id: String) {
        guard !busy else { return }
        selecting = id
        perform {
            defer { selecting = nil }
            try await store.chooseHarness(id)
        }
    }

    private func authenticationText(_ auth: SetupAuthentication) -> String {
        switch auth.status {
        case .authenticated: String(localized: "認証済みです。確認して案内役との会話を始めてください。")
        case .blocked: String(localized: "認証に必要な操作を確認してください。")
        case .failed: String(localized: "認証に失敗しました。表示された理由を確認してください。")
        case .waiting: String(localized: "公式認証の完了を待っています。")
        }
    }

    private func perform(method: String = "POST", _ action: @escaping () async throws -> Void) {
        guard !busy else { return }
        busy = true
        errorText = nil
        Task {
            defer { busy = false }
            do { try await action() }
            catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
            catch {
                errorText = method == "GET" ? error.localizedDescription : BellAPIError.operationFailureMessage(error)
                store.api.diagnostics.report(error, path: "/api/setup", method: method, observation: method == "GET" ? .read(error, retainedData: store.setup != nil) : .secretWrite)
            }
        }
    }
}
