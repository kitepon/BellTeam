import SwiftUI

/// The official login's live screen with an always-available input (auth-unification D3, docs/architecture/modules/apple/requests-and-auth.md inTerminal).
/// `auth.url` / `auth.userCode` are best-effort one-tap hints above it and never gate the input.
struct AuthenticationTerminalPanel: View {
    let auth: SetupAuthentication
    let terminal: AuthenticationTerminal
    let busy: Bool
    let onSend: (_ text: String?, _ submit: Bool?, _ key: String?) -> Void
    @State private var text = ""

    private static let keyLabels = ["Enter": "Enter", "Up": "↑", "Down": "↓", "Left": "←", "Right": "→", "Escape": "Esc",
                                    "Tab": "Tab", "Backspace": "⌫", "Ctrl+C": "Ctrl+C", "Space": "Space"]
    private var enabled: Bool { terminal.alive && !busy }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if let url = AuthenticationUI.officialURL(auth.url) {
                Link("公式サイトを開く", destination: url).buttonStyle(.borderless).accessibilityIdentifier("harness-auth-link")
            }
            if let code = auth.userCode, !code.isEmpty {
                HStack {
                    Text(code).font(.title3.monospaced()).textSelection(.enabled).accessibilityIdentifier("harness-auth-code")
                    Button("コピー") { UIPasteboard.general.string = code }.buttonStyle(.borderless)
                }
            }
            ScrollView([.vertical, .horizontal]) {
                Text(terminal.screen.isEmpty ? " " : terminal.screen)
                    .font(.system(.caption, design: .monospaced)).foregroundStyle(.white)
                    .textSelection(.enabled).fixedSize(horizontal: true, vertical: false)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(10)
            }
            .defaultScrollAnchor(.bottom)
            .frame(minHeight: 160, maxHeight: 280)
            .background(Color.black.opacity(0.9), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .accessibilityIdentifier("auth-terminal-screen")
            if !terminal.alive {
                Text("認証の画面は終了しました。").font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
            }
            HStack {
                TextField("入力（Returnで送る）", text: $text, prompt: BellTheme.prompt("入力（Returnで送る）"))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.send).onSubmit(send)
                    .disabled(!enabled).accessibilityIdentifier("auth-terminal-input")
                Button("送る", action: send).buttonStyle(.bordered).disabled(!enabled).accessibilityIdentifier("auth-terminal-send")
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 64), spacing: 8)], alignment: .leading, spacing: 8) {
                ForEach(AuthenticationTerminalInput.keys, id: \.self) { key in
                    Button(Self.keyLabels[key] ?? key) { onSend(nil, nil, key) }
                        .buttonStyle(.bordered).controlSize(.small).disabled(!enabled)
                        .accessibilityIdentifier("auth-terminal-key-\(key)")
                }
            }
        }
    }

    /// Empty text sends Enter (the CLI's "continue"), so the send button never posts an empty text.
    private func send() {
        guard enabled else { return }
        if text.isEmpty { onSend(nil, nil, "Enter") } else { onSend(text, true, nil) }
        text = ""
    }
}
