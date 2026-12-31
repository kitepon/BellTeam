import SwiftUI

/// Aitermが観測した段階だけを表示する。Apple側はCLIの画面文から入力種別を推測しない。
/// 案内のカード（auth_ui）を先に出し、生の画面は折りたたむ（docs/architecture/modules/apple/requests-and-auth.md）。
struct AuthenticationInstructions: View {
    let auth: SetupAuthentication
    @Binding var code: String
    let busy: Bool
    /// The settings login screen already says the state in its own words; it shows the guidance lead only when true (onboarding).
    var showsServerText = true
    /// A server sentence shown above the steps even when `showsServerText` is off (OpenCode's paste-the-address instruction).
    var note: String? = nil
    /// Only OpenCode carries a note: its sign-in hands back a page address, not a code.
    private var pastesAddress: Bool { note != nil }
    /// The code is being sent: the send button says so.
    var sending = false
    let onRespond: (AuthenticationReply.Response, AuthenticationUI) -> Void
    /// Set: the live screen is available below the guidance whenever `auth.terminal` exists.
    var onTerminal: ((_ text: String?, _ submit: Bool?, _ key: String?) -> Void)? = nil
    /// nil: follow the automatic rule; set once the user presses the disclosure.
    @State private var terminalOpen: Bool?
    @State private var copied: String?

    private var guided: AuthenticationUI? {
        guard let ui = auth.authUi, ui.stage != .unavailable, ui.stage != .failed else { return nil }
        return ui
    }
    private var expanded: Bool { terminalOpen ?? Self.expandsTerminal(auth) }
    static func expandsTerminal(_ auth: SetupAuthentication) -> Bool {
        auth.authUi == nil || auth.authUi?.stage == .unavailable || auth.status == .failed
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let note, !note.isEmpty {
                Text(note).font(.subheadline).foregroundStyle(BellTheme.ink).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("harness-auth-note")
            }
            if let ui = guided {
                stage(ui)
            } else if showsServerText, let message = auth.authUi?.message ?? auth.message, !message.isEmpty {
                Text(message).font(.subheadline).foregroundStyle(BellTheme.muted)
            }
            if let terminal = auth.terminal, let onTerminal {
                Button { terminalOpen = !expanded } label: {
                    HStack(spacing: 8) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        Text("ターミナル画面・キー操作を表示（うまく進まないとき）").multilineTextAlignment(.leading)
                    }
                    .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                }
                .buttonStyle(.borderless)
                .accessibilityIdentifier("auth-terminal-disclosure")
                if expanded {
                    AuthenticationTerminalPanel(auth: auth, terminal: terminal, busy: busy, showsLink: guided == nil, onSend: onTerminal)
                }
            }
        }
    }

    @ViewBuilder private func stage(_ ui: AuthenticationUI) -> some View {
        if showsServerText, let lead = lead(ui.stage) {
            Text(lead).font(.subheadline).foregroundStyle(BellTheme.muted)
        }
        switch ui.stage {
        case .pasteCode:
            card("1. 公式サイトを開いてログイン") {
                if !pastesAddress {
                    Text("ログイン後に認証コードが表示されたらコピーしてください。").font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                }
                openPage(ui)
            }
            if ui.input == .authorizationCode { pasteStep(ui) }
        case .deviceCode:
            card("1. 確認コードをコピー") {
                if let userCode = ui.userCode, !userCode.isEmpty {
                    Text(userCode).font(.title2.monospaced()).foregroundStyle(BellTheme.ink).textSelection(.enabled)
                        .accessibilityIdentifier("harness-auth-code")
                    copyButton("コードをコピー", value: userCode).accessibilityIdentifier("harness-auth-copy-code")
                }
            }
            card("2. 公式サイトを開いてコードを入力") {
                openPage(ui)
                waiting("ログイン完了を自動で待っています…")
            }
        case .openUrl, .waiting:
            if ui.officialURL != nil || ui.stage == .openUrl {
                card("1. 公式サイトを開いてログイン") {
                    openPage(ui)
                    waiting("ブラウザーでのログイン完了を待っています…（完了すると自動で切り替わります）")
                }
            } else {
                waiting("ブラウザーでのログイン完了を待っています…（完了すると自動で切り替わります）")
            }
        case .select:
            if !ui.canRespond {
                unconfirmed
            } else {
                ForEach(ui.choices) { choice in
                    Button(choice.label) { onRespond(.choice(choice.id), ui) }
                        .buttonStyle(.bordered)
                        .disabled(busy)
                        .accessibilityIdentifier("harness-auth-choice-\(choice.id)")
                }
            }
        case .complete, .failed, .unavailable:
            EmptyView()
        }
    }

    private func lead(_ stage: AuthenticationUI.Stage) -> LocalizedStringKey? {
        switch stage {
        case .pasteCode: "公式サイトでログインし、表示された認証コードを貼り付けます。"
        case .deviceCode: "下の確認コードをコピーしてから公式サイトを開き、コードを入力してログインします。"
        case .openUrl, .waiting: "公式サイトを開いてログインを完了してください。完了すると自動で切り替わります。"
        case .select: "公式ログインの進め方を選んでください。"
        case .complete, .failed, .unavailable: nil
        }
    }

    private func card(_ title: LocalizedStringKey, @ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.headline).foregroundStyle(BellTheme.ink)
            content()
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .bellCard()
    }

    // Every control has its own style: in a Form row a default-style Link or Button answers a tap anywhere in the row
    // (134 on the real iPhone/iPad).
    @ViewBuilder private func openPage(_ ui: AuthenticationUI) -> some View {
        if let url = ui.officialURL {
            Link(destination: url) { Text("公式サイトを開く").frame(maxWidth: .infinity) }
                .buttonStyle(.bellPrimary)
                .accessibilityIdentifier("harness-auth-link")
            copyButton("URLをコピー", value: url.absoluteString).accessibilityIdentifier("harness-auth-copy-url")
        } else {
            Text("公式サイトのURLを確認できません。状態を更新してください。")
                .font(.footnote).foregroundStyle(BellTheme.danger)
        }
    }

    private func copyButton(_ title: LocalizedStringKey, value: String) -> some View {
        Button(copied == value ? "コピーしました" : title) {
            UIPasteboard.general.string = value
            copied = value
        }
        .buttonStyle(.bordered)
    }

    private func waiting(_ text: LocalizedStringKey) -> some View {
        HStack(spacing: 10) {
            ProgressView().controlSize(.small)
            Text(text).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
        }
    }

    private var unconfirmed: some View {
        Text("操作の対象を確認できません。状態を更新してください。")
            .font(.footnote).foregroundStyle(BellTheme.danger)
    }

    @ViewBuilder private func pasteStep(_ ui: AuthenticationUI) -> some View {
        let live = auth.terminal?.alive == true && onTerminal != nil
        let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
        let label: LocalizedStringKey = pastesAddress ? "アドレスを送る" : "認証コードを貼り付け"
        card(pastesAddress ? "2. 開けなかったページのアドレスを貼り付け" : "2. 表示された認証コードを貼り付け") {
            if live || ui.canRespond {
                HStack(spacing: 8) {
                    SecureField(label, text: $code, prompt: pastesAddress ? BellTheme.prompt(verbatim: "http://127.0.0.1…") : BellTheme.prompt("認証コードを貼り付け"))
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .textContentType(.oneTimeCode)
                        .disabled(busy)
                        .accessibilityIdentifier("harness-auth-input")
                    Button("ペースト") {
                        code = (UIPasteboard.general.string ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    }
                    .buttonStyle(.bordered).disabled(busy)
                    .accessibilityIdentifier("harness-auth-paste")
                }
                Button {
                    if live { onTerminal?(trimmed, true, nil); code = "" }
                    else { onRespond(.authorizationCode(trimmed), ui) }
                } label: {
                    Text(sending ? "認証しています…" : pastesAddress ? "アドレスを送る" : "認証コードを送る").frame(maxWidth: .infinity)
                }
                .buttonStyle(.bellPrimary)
                .disabled(busy || trimmed.isEmpty)
                .accessibilityIdentifier("harness-auth-submit")
            } else {
                unconfirmed
            }
        }
    }
}
