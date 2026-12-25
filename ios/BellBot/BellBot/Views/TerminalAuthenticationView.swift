import SwiftUI

/// The official AI login on a registered remote terminal (`/api/harness-auth?terminalId=`, Owner only). With `harnessID` it opens that AI's login
/// directly (the launch notice's action); without it, the five AIs of the terminal.
struct TerminalAuthenticationPage: View {
    let terminalId: String
    var harnessID: String? = nil
    @EnvironmentObject private var store: AppStore
    @State private var options: [HarnessAuthenticationOption]?
    @State private var errorText: String?

    /// A member's `harness` is the launch name (`claude-code`, `codex-cli`…); the option ids are `claude`, `codex`…
    private var direct: HarnessAuthenticationOption? {
        guard let harnessID else { return nil }
        return options?.first { $0.id == harnessID || harnessID.hasPrefix($0.id + "-") }
    }

    var body: some View {
        Group {
            if let direct {
                HarnessAuthenticationView(harness: direct, api: store.api, terminalId: terminalId)
            } else if let options, harnessID == nil {
                Form {
                    Section {
                        ForEach(options) { option in
                            NavigationLink { HarnessAuthenticationView(harness: option, api: store.api, terminalId: terminalId) } label: {
                                Text(option.name)
                            }
                            .accessibilityIdentifier("terminal-auth-\(option.id)")
                        }
                    } footer: { Group {
                        Text("この端末の公式のログインを、ここから進めます。SSHやPowerShellを開く必要はありません。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
                    }
                }
                .settingsSubPage()
                .navigationTitle(terminalId)
            } else {
                Form {
                    Section {
                        if let errorText {
                            Text(errorText).foregroundStyle(BellTheme.danger).accessibilityIdentifier("terminal-auth-error")
                            Button("読み直す") { Task { await load() } }
                        } else if options != nil {
                            Text("この端末では、このAIの認証を選べません。")
                        } else {
                            ProgressView("端末のAIを確認しています。")
                        }
                    }
                }
                .settingsSubPage()
                .navigationTitle(terminalId)
            }
        }
        .task { await load() }
    }

    private func load() async {
        errorText = nil
        do {
            let response: HarnessAuthenticationsResponse = try await store.api.get("/api/harness-auth?terminalId=" + (terminalId.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? terminalId))
            options = response.harnesses
        } catch is CancellationError {
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            errorText = error.localizedDescription
            store.api.diagnostics.report(error, path: "/api/harness-auth", method: "GET", observation: .read(error, retainedData: options != nil))
        }
    }
}

/// The launch notice's direct action: `AGENT_AUTH_REQUIRED` on a terminal member opens that terminal's login for the member's AI.
struct SeatAuthenticationButton: View {
    let seatLaunch: SeatLaunch?
    let harness: String
    @EnvironmentObject private var store: AppStore
    @State private var open = false

    static func applies(_ seatLaunch: SeatLaunch?) -> Bool { seatLaunch?.code == "AGENT_AUTH_REQUIRED" && seatLaunch?.terminalId?.isEmpty == false }

    var body: some View {
        if Self.applies(seatLaunch), let terminalId = seatLaunch?.terminalId {
            Button("この端末で認証する") { open = true }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("seat-launch-auth")
                .sheet(isPresented: $open) {
                    NavigationStack {
                        TerminalAuthenticationPage(terminalId: terminalId, harnessID: harness)
                            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { open = false } } }
                    }
                    .environmentObject(store)
                }
        }
    }
}
