import SwiftUI

/// Aitermが観測した段階だけを表示する。Apple側はCLIの画面文から入力種別を推測しない。
struct AuthenticationInstructions: View {
    let auth: SetupAuthentication
    @Binding var code: String
    let busy: Bool
    /// The settings login screen already says the state in its own words; it shows the server's title and message only when true (onboarding).
    var showsServerText = true
    /// The code is being sent: the send button says so.
    var sending = false
    let onRespond: (AuthenticationReply.Response, AuthenticationUI) -> Void
    /// Set: the live screen is drawn whenever `auth.terminal` exists; without it (older server) the stage form below stays.
    var onTerminal: ((_ text: String?, _ submit: Bool?, _ key: String?) -> Void)? = nil

    var body: some View {
        if let terminal = auth.terminal, let onTerminal {
            AuthenticationTerminalPanel(auth: auth, terminal: terminal, busy: busy, onSend: onTerminal)
        } else if let ui = auth.authUi {
            VStack(alignment: .leading, spacing: 12) {
                if showsServerText {
                    Text(ui.title).font(.headline)
                    Text(ui.message).font(.subheadline)
                }
                if let url = ui.officialURL {
                    // Every control here has its own style: in a Form row a default-style Link or Button answers a tap
                    // anywhere in the row, so touching the code field opened the browser (134 on the real iPhone/iPad).
                    Link("公式サイトを開く", destination: url)
                        .buttonStyle(.borderless)
                        .accessibilityIdentifier("harness-auth-link")
                } else if ui.stage == .openUrl || ui.stage == .deviceCode || ui.stage == .pasteCode {
                    Text("公式サイトのURLを確認できません。状態を更新してください。")
                        .font(.footnote).foregroundStyle(BellTheme.danger)
                }
                if let userCode = ui.userCode, !userCode.isEmpty {
                    Text("利用者コード").font(.caption)
                    Text(userCode).font(.title3.monospaced()).textSelection(.enabled)
                        .accessibilityIdentifier("harness-auth-code")
                }
                if ui.canRespond {
                    switch ui.input {
                    case .authorizationCode:
                        SecureField("認証コード", text: $code, prompt: BellTheme.prompt("認証コード"))
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .textContentType(.oneTimeCode)
                            .disabled(busy)
                            .accessibilityIdentifier("harness-auth-input")
                        Button(sending ? "送っています…" : "認証コードを送る") {
                            onRespond(.authorizationCode(code), ui)
                        }
                        .buttonStyle(.bellPrimary)
                        .disabled(busy || code.isEmpty)
                        .accessibilityIdentifier("harness-auth-submit")
                    case .choice:
                        ForEach(ui.choices) { choice in
                            Button(choice.label) { onRespond(.choice(choice.id), ui) }
                                .buttonStyle(.bordered)
                                .disabled(busy)
                                .accessibilityIdentifier("harness-auth-choice-\(choice.id)")
                        }
                    case nil: EmptyView()
                    }
                } else if ui.input != nil {
                    Text("操作の対象を確認できません。状態を更新してください。")
                        .font(.footnote).foregroundStyle(BellTheme.danger)
                }
            }
        } else if showsServerText, let message = auth.message, !message.isEmpty {
            Text(message).font(.subheadline)
        }
    }
}
