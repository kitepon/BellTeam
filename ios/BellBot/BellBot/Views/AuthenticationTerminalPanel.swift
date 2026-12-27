import SwiftUI

/// The official login's live screen with an always-available input (auth-unification D3, docs/architecture/modules/apple/requests-and-auth.md inTerminal).
/// `auth.url` / `auth.userCode` are best-effort one-tap hints above it and never gate the input.
struct AuthenticationTerminalPanel: View {
    let auth: SetupAuthentication
    let terminal: AuthenticationTerminal
    let busy: Bool
    /// False while the guidance card above already shows the official link and code.
    var showsLink = true
    let onSend: (_ text: String?, _ submit: Bool?, _ key: String?) -> Void
    @State private var text = ""
    @Environment(\.horizontalSizeClass) private var widthClass

    /// PTY rows without the blank ones above and below the CLI's output: with a bottom anchor they showed as a black box.
    static func trimmed(_ screen: String) -> String {
        var rows = screen.components(separatedBy: "\n")[...]
        while rows.last?.allSatisfy(\.isWhitespace) == true { rows = rows.dropLast() }
        while rows.first?.allSatisfy(\.isWhitespace) == true { rows = rows.dropFirst() }
        return rows.joined(separator: "\n")
    }

    private static let keyLabels = ["Enter": "Enter", "Up": "↑", "Down": "↓", "Left": "←", "Right": "→", "Escape": "Esc",
                                    "Tab": "Tab", "Backspace": "⌫", "Ctrl+C": "Ctrl+C", "Space": "Space"]
    private var enabled: Bool { terminal.alive && !busy }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if showsLink, let url = AuthenticationUI.officialURL(auth.url) {
                Link("公式サイトを開く", destination: url).buttonStyle(.borderless).accessibilityIdentifier("harness-auth-link")
            }
            if showsLink, let code = auth.userCode, !code.isEmpty {
                HStack {
                    Text(code).font(.title3.monospaced()).textSelection(.enabled).accessibilityIdentifier("harness-auth-code")
                    Button("コピー") { UIPasteboard.general.string = code }.buttonStyle(.borderless)
                }
            }
            let screen = Self.trimmed(terminal.screen)
            let wraps = widthClass == .compact
            ScrollView(wraps ? .vertical : [.vertical, .horizontal]) {
                Group {
                    if screen.isEmpty { Text("CLIを起動しています…").foregroundStyle(.white.opacity(0.7)) }
                    else { Text(verbatim: screen).foregroundStyle(.white) }
                }
                .font(.system(.caption, design: .monospaced))
                .textSelection(.enabled).fixedSize(horizontal: !wraps, vertical: true)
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
