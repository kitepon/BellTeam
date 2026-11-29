import SwiftUI

struct MachineSeatStatusSection: View {
    let bot: Bot
    @EnvironmentObject private var store: AppStore

    var body: some View {
        MachineSeatStatusReader(bot: bot)
            .id(Identity(botID: bot.id, server: store.serverURL, generation: store.conversationGeneration))
    }

    private struct Identity: Hashable {
        let botID: String
        let server: URL?
        let generation: Int
    }
}

private struct MachineSeatStatusReader: View {
    let bot: Bot
    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase
    @State private var snapshot: SeatCapabilities?
    @State private var errorText: String?
    @State private var retry = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let snapshot { SeatCapabilitiesView(snapshot: snapshot) }
            if let errorText {
                Text("席の状態を取得できません。再試行中です。\n\(errorText)")
                    .foregroundStyle(BellTheme.muted)
                Button("今すぐ再読み込み") { retry += 1 }
                    .buttonStyle(.borderless)
            }
        }
        .task(id: ReadTrigger(active: scenePhase == .active, online: bot.online,
                              workState: bot.currentWork?.state, connectionRevision: store.eventConnectionRevision, retry: retry)) {
            if scenePhase == .active { await read() }
        }
    }

    private struct ReadTrigger: Equatable {
        let active: Bool
        let online: Bool
        let workState: String?
        let connectionRevision: Int
        let retry: Int
    }

    private func read() async {
        let path = ChatTarget.bot(bot.id).path + "/seat-capabilities"
        var delay = 1
        while !Task.isCancelled {
            do {
                let loaded: SeatCapabilities = try await store.api.get(path)
                try Task.checkCancellation()
                guard loaded.schema == "bellteam.seat-capabilities.v1" else { throw BellAPIError.invalidResponse }
                snapshot = loaded
                errorText = nil
                return
            } catch {
                if Task.isCancelled { return }
                snapshot = nil
                switch error {
                case BellAPIError.httpStatus(404, _, _),
                     BellAPIError.httpStatus(503, "SEAT_CAPABILITIES_UNAVAILABLE", _):
                    errorText = nil
                    return
                case _ where BellAPIError.isAuthenticationError(error):
                    store.requireLogin(for: error)
                    return
                default:
                    if delay == 1 {
                        store.api.diagnostics.report(error, path: path, method: "GET", observation: .read(error, retainedData: false))
                    }
                    errorText = error.localizedDescription
                }
                do { try await Task.sleep(for: .seconds(delay)) }
                catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }
}

struct SeatCapabilitiesView: View {
    let snapshot: SeatCapabilities

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            LabeledContent {
                VStack(alignment: .trailing, spacing: 3) {
                    Text((snapshot.seat.state ?? .unknown).title)
                        .foregroundStyle(BellTheme.ink)
                    Text(snapshot.seat.temporaryAvailability.title)
                        .font(.footnote)
                        .foregroundStyle(BellTheme.muted)
                }
            } label: {
                Label("席の状態", systemImage: "desktopcomputer")
            }
            .accessibilityIdentifier("machine-seat-state")
            DisclosureGroup("操作の対応状況") {
                VStack(alignment: .leading, spacing: 9) {
                    ForEach(SeatCapabilities.Operation.allCases, id: \.self) { operation in
                        let status = snapshot.status(for: operation)
                        LabeledContent {
                            Label(status.title, systemImage: status.symbol)
                                .foregroundStyle(status == .supported ? BellTheme.ink : BellTheme.muted)
                        } label: {
                            Text(operation.title)
                        }
                        .accessibilityIdentifier("machine-seat-operation-\(operation.rawValue)")
                    }
                }
                .padding(.top, 8)
            }
            .accessibilityIdentifier("machine-seat-capabilities")
        }
    }
}

private extension SeatCapabilities.State {
    var title: LocalizedStringKey {
        switch self {
        case .idle: "待機中"
        case .busy: "作業中"
        case .blocked: "応答待ち"
        case .hibernated: "休止中"
        case .dead, .missing: "停止中"
        case .unknown: "状態未確認"
        }
    }
}

private extension SeatCapabilities.Availability {
    var title: LocalizedStringKey {
        switch self {
        case .available: "稼働を確認済み"
        case .temporarilyUnavailable: "現在は利用できません"
        case .unknown: "稼働を確認できません"
        }
    }
}

private extension SeatCapabilities.Status {
    var title: LocalizedStringKey {
        switch self {
        case .supported: "対応"
        case .unsupported: "非対応"
        case .unavailable: "未確認"
        }
    }

    var symbol: String {
        switch self {
        case .supported: "checkmark.circle"
        case .unsupported: "minus.circle"
        case .unavailable: "questionmark.circle"
        }
    }
}

private extension SeatCapabilities.Operation {
    var title: LocalizedStringKey {
        switch self {
        case .streamRead: "会話の進捗"
        case .streamAnswer: "質問への回答"
        case .approval: "実行の許可"
        case .modeSelection: "実行モード"
        case .inspection: "席の詳細"
        case .compact: "会話の圧縮"
        case .review: "レビュー"
        case .mcpControls: "MCPの状態と再接続"
        case .revert: "巻き戻し"
        }
    }
}

#Preview("Machine seat capability states") {
    let snapshot = SeatCapabilities(
        schema: "bellteam.seat-capabilities.v1",
        seat: .init(state: .hibernated, temporaryAvailability: .temporarilyUnavailable),
        capabilities: ["stream_read": .init(status: .supported),
                       "approval_inspect_respond": .init(status: .unsupported)]
    )
    SeatCapabilitiesView(snapshot: snapshot)
        .padding()
        .bellCard()
        .padding()
}
