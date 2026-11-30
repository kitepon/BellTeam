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

// MARK: - Chat Composer Machine Seat Control Bar (2-axis modes, inline model/effort/fast, inspection & MCP)

struct SeatEffectiveState: Decodable, Equatable {
    let model: String?
    let effort: String?
    let mode: String?
    let auto_approve: Bool?
    let available_modes: [String]?
}

struct SeatInspectionSnapshot: Decodable {
    let schema: String?
    let botId: String?
    let harness: String?
    let machine: Bool?
    let state: String?
    let interactionMode: String?
    let runtimeMode: String?
    let planSupported: Bool?
    let effective: SeatEffectiveState?
    let mcpServers: [SeatMcpServerEntry]?
}

struct SeatMcpServerEntry: Decodable, Identifiable {
    let name: String
    let status: String?
    let enabled: Bool?

    var id: String { name }

    private enum CodingKeys: String, CodingKey { case name, status, enabled, serverName }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = (try? c.decode(String.self, forKey: .name))
            ?? (try? c.decode(String.self, forKey: .serverName))
            ?? "MCP"
        status = try? c.decodeIfPresent(String.self, forKey: .status)
        enabled = try? c.decodeIfPresent(Bool.self, forKey: .enabled)
    }
}

private struct SeatControlSetModesRequest: Encodable {
    let type = "set_modes"
    let interactionMode: String
    let runtimeMode: String
}

private struct SeatControlMcpRequest: Encodable {
    let type: String
    let serverName: String
    let enabled: Bool?
}

private struct SeatControlResponse: Decodable {
    let ok: Bool?
    let interactionMode: String?
    let runtimeMode: String?
    let appliedLive: Bool?
    let effective: SeatEffectiveState?
}

private struct InlineModelPatchRequest: Encodable {
    let model: String
    let reasoningEffort: String
    let fastMode: Bool
    let originalFastMode: Bool

    private enum CodingKeys: String, CodingKey { case model, reasoningEffort, fastMode }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(model, forKey: .model)
        try c.encode(reasoningEffort, forKey: .reasoningEffort)
        if fastMode != originalFastMode {
            try c.encode(fastMode, forKey: .fastMode)
        }
    }
}

private struct InlineModelPatchResponse: Decodable {
    let bot: Bot
}

struct ChatSeatControlBar: View {
    let bot: Bot
    @EnvironmentObject private var store: AppStore
    @State private var busy = false
    @State private var errorNotice: String?
    @State private var showingModelSheet = false
    @State private var showingInspectSheet = false

    private var isPlan: Bool { bot.interactionMode == "plan" }
    private var isSupervised: Bool { bot.runtimeMode == "supervised" }
    private var planSupported: Bool { bot.harness != "grok" }

    private var modelBadgeText: String {
        let base = bot.model.isEmpty ? String(localized: "既定モデル") : bot.model
        let effort = bot.reasoningEffort.isEmpty ? "" : " · \(bot.reasoningEffort)"
        return base + effort
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    Button {
                        Task { await updateModes(interactionMode: isPlan ? "default" : "plan", runtimeMode: bot.runtimeMode) }
                    } label: {
                        Label(isPlan ? String(localized: "Plan") : String(localized: "標準"),
                              systemImage: isPlan ? "map.fill" : "map")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(isPlan ? BellTheme.violet.opacity(0.18) : BellTheme.canvas,
                                        in: Capsule())
                            .overlay(Capsule().strokeBorder(isPlan ? BellTheme.violet : BellTheme.line))
                            .foregroundStyle(!planSupported ? BellTheme.muted : (isPlan ? BellTheme.violet : BellTheme.ink))
                    }
                    .buttonStyle(.plain)
                    .disabled(busy || !planSupported)
                    .help(planSupported ? String(localized: "Planモードを切り替え") : String(localized: "GrokはPlanモードに未対応です"))
                    .accessibilityIdentifier("seat-mode-plan-toggle")

                    Button {
                        Task { await updateModes(interactionMode: bot.interactionMode, runtimeMode: isSupervised ? "turbo" : "supervised") }
                    } label: {
                        Label(isSupervised ? String(localized: "確認あり") : String(localized: "Turbo"),
                              systemImage: isSupervised ? "hand.raised.fill" : "bolt.fill")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(isSupervised ? Color.orange.opacity(0.16) : BellTheme.mint.opacity(0.16),
                                        in: Capsule())
                            .overlay(Capsule().strokeBorder(isSupervised ? Color.orange : BellTheme.mint))
                            .foregroundStyle(isSupervised ? Color.orange : BellTheme.ink)
                    }
                    .buttonStyle(.plain)
                    .disabled(busy)
                    .accessibilityIdentifier("seat-mode-runtime-toggle")

                    Button { showingModelSheet = true } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "cpu")
                            Text(modelBadgeText).lineLimit(1)
                            if bot.fastMode { Image(systemName: "bolt.fill").foregroundStyle(.orange) }
                        }
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 10).padding(.vertical, 5)
                        .background(BellTheme.canvas, in: Capsule())
                        .overlay(Capsule().strokeBorder(BellTheme.line))
                        .foregroundStyle(BellTheme.ink)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("seat-inline-model-button")

                    Button { showingInspectSheet = true } label: {
                        Label(String(localized: "席の状態"), systemImage: "gauge.with.dots.needle.33percent")
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 10).padding(.vertical, 5)
                            .background(BellTheme.canvas, in: Capsule())
                            .overlay(Capsule().strokeBorder(BellTheme.line))
                            .foregroundStyle(BellTheme.muted)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("seat-inspect-button")
                }
                .padding(.horizontal, 2)
            }
            if let errorNotice {
                Text(errorNotice)
                    .font(.caption2)
                    .foregroundStyle(.red)
                    .padding(.horizontal, 4)
            }
        }
        .sheet(isPresented: $showingModelSheet) {
            InlineModelPickerSheet(bot: bot)
                .environmentObject(store)
                .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showingInspectSheet) {
            SeatInspectionSheet(bot: bot)
                .environmentObject(store)
                .presentationDetents([.medium, .large])
        }
    }

    private func updateModes(interactionMode: String, runtimeMode: String) async {
        busy = true
        errorNotice = nil
        defer { busy = false }
        do {
            let path = ChatTarget.bot(bot.id).path + "/seat-control"
            let _: SeatControlResponse = try await store.api.post(
                path,
                body: SeatControlSetModesRequest(interactionMode: interactionMode, runtimeMode: runtimeMode)
            )
            try await store.refresh()
        } catch {
            errorNotice = error.localizedDescription
        }
    }
}

private struct InlineModelPickerSheet: View {
    let bot: Bot
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var model: String
    @State private var effort: String
    @State private var fastMode: Bool
    @State private var catalog: HarnessModels?
    @State private var loading = true
    @State private var saving = false
    @State private var errorText: String?

    init(bot: Bot) {
        self.bot = bot
        _model = State(initialValue: bot.model)
        _effort = State(initialValue: bot.reasoningEffort)
        _fastMode = State(initialValue: bot.fastMode)
    }

    private var availableEfforts: [String] {
        guard let catalog else { return [] }
        let selected = catalog.models.first { $0.id == model } ?? catalog.models.first { $0.id == catalog.defaultModel }
        return selected?.efforts ?? catalog.efforts
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("モデルと推論エフォート") {
                    if loading {
                        ProgressView()
                    } else {
                        Picker("モデル", selection: $model) {
                            Text("CLIの既定").tag("")
                            ForEach(catalog?.models ?? [], id: \.id) { item in
                                Text(item.label).tag(item.id)
                            }
                        }
                        if !availableEfforts.isEmpty {
                            Picker("エフォート", selection: $effort) {
                                Text("CLIの既定").tag("")
                                ForEach(availableEfforts, id: \.self) { level in
                                    Text(level).tag(level)
                                }
                            }
                        }
                        Toggle("ファストモード", isOn: $fastMode)
                    }
                }
                if let statusLine = ConfigurationApplication.line(for: bot) {
                    Section("適用状態") {
                        Text(statusLine).font(.footnote).foregroundStyle(BellTheme.muted)
                    }
                }
                if let errorText {
                    Section { Text(errorText).foregroundStyle(.red).font(.footnote) }
                }
            }
            .navigationTitle("\(bot.displayName)のモデル設定")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存して反映") { Task { await save() } }
                        .disabled(saving || loading)
                }
            }
            .task { await loadCatalog() }
        }
    }

    private func loadCatalog() async {
        loading = true
        defer { loading = false }
        do {
            let response: ModelsResponse = try await store.api.get("/api/models")
            catalog = response.models[bot.harness]
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func save() async {
        saving = true
        errorText = nil
        defer { saving = false }
        do {
            let _: InlineModelPatchResponse = try await store.api.patch(
                ChatTarget.bot(bot.id).path,
                body: InlineModelPatchRequest(model: model, reasoningEffort: effort, fastMode: fastMode, originalFastMode: bot.fastMode)
            )
            try await store.refresh()
            dismiss()
        } catch {
            errorText = error.localizedDescription
        }
    }
}

private struct SeatInspectionSheet: View {
    let bot: Bot
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var inspection: SeatInspectionSnapshot?
    @State private var loading = true
    @State private var errorText: String?
    @State private var actionNotice: String?

    var body: some View {
        NavigationStack {
            List {
                if loading && inspection == nil {
                    ProgressView()
                }
                if let inspection {
                    Section("実効状態") {
                        LabeledContent("ハーネス", value: inspection.harness ?? bot.harness)
                        LabeledContent("稼働状態", value: inspection.state ?? "unknown")
                        LabeledContent("実効モデル", value: inspection.effective?.model ?? (bot.model.isEmpty ? "既定" : bot.model))
                        LabeledContent("実効エフォート", value: inspection.effective?.effort ?? (bot.reasoningEffort.isEmpty ? "既定" : bot.reasoningEffort))
                        LabeledContent("対話モード", value: (inspection.interactionMode ?? bot.interactionMode) == "plan" ? "Plan" : "標準")
                        LabeledContent("権限モード", value: (inspection.runtimeMode ?? bot.runtimeMode) == "supervised" ? "確認あり" : "Turbo")
                    }
                    if let servers = inspection.mcpServers, !servers.isEmpty {
                        Section("席ローカル MCP") {
                            ForEach(servers) { server in
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(server.name).font(.body.weight(.medium))
                                        if let status = server.status {
                                            Text(status).font(.caption).foregroundStyle(BellTheme.muted)
                                        }
                                    }
                                    Spacer()
                                    if inspection.harness == "claude-machine" {
                                        Button("再接続") { Task { await reconnect(server.name) } }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                    }
                                }
                            }
                        }
                    }
                }
                Section("機械の口の機能") {
                    MachineSeatStatusSection(bot: bot)
                }
                if let actionNotice {
                    Section { Text(actionNotice).font(.footnote).foregroundStyle(BellTheme.mint) }
                }
                if let errorText {
                    Section { Text(errorText).font(.footnote).foregroundStyle(.red) }
                }
            }
            .navigationTitle("\(bot.displayName)の席の状態")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("更新") { Task { await load() } }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("閉じる") { dismiss() }
                }
            }
            .task { await load() }
        }
    }

    private func load() async {
        loading = true
        errorText = nil
        defer { loading = false }
        do {
            inspection = try await store.api.get(ChatTarget.bot(bot.id).path + "/seat-inspection")
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func reconnect(_ serverName: String) async {
        actionNotice = nil
        errorText = nil
        do {
            let _: SeatControlResponse = try await store.api.post(
                ChatTarget.bot(bot.id).path + "/seat-control",
                body: SeatControlMcpRequest(type: "mcp_reconnect", serverName: serverName, enabled: nil)
            )
            actionNotice = "\(serverName) に再接続を要求しました。"
            await load()
        } catch {
            errorText = error.localizedDescription
        }
    }
}
