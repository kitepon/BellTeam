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
    var title: String {
        switch self {
        case .supported: String(localized: "対応")
        case .unsupported: String(localized: "非対応")
        case .unavailable: String(localized: "未確認")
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
    let autoApprove: Bool?
    let approvalPolicy: String?

    var approvalLabel: String? {
        if let autoApprove { return autoApprove ? String(localized: "Turbo") : String(localized: "確認あり") }
        return approvalPolicy
    }
}

struct SeatInspectionSnapshot: Decodable {
    let schema: String?
    let botId: String?
    let harness: String?
    let machine: Bool?
    let state: String?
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

struct ChatSeatControlBar: View {
    let bot: Bot
    @EnvironmentObject private var store: AppStore
    @State private var busy = false
    @Environment(\.scenePhase) private var scenePhase
    @State private var capabilities: SeatCapabilities?
    @State private var capabilityNotice: String?
    @State private var modeUnavailable: String?
    @State private var inspectionUnavailable: String?
    @State private var modeNotice: String?
    @State private var showingModelSheet = false
    @State private var showingInspectSheet = false

    private var isPlan: Bool { bot.interactionMode == "plan" }
    private var isSupervised: Bool { bot.runtimeMode == "supervised" }
    private var planSupported: Bool { bot.harness != "grok" }
    private var canSelectModes: Bool {
        isAvailable(.modeSelection) && modeUnavailable == nil
    }
    private var canInspect: Bool {
        isAvailable(.inspection) && inspectionUnavailable == nil
    }

    private func isAvailable(_ operation: SeatCapabilities.Operation) -> Bool {
        capabilities?.seat.temporaryAvailability == .available
            && capabilities?.status(for: operation) == .supported
    }

    private var modelBadgeText: String {
        let base = bot.model.isEmpty ? String(localized: "既定モデル") : bot.model
        let effort = bot.reasoningEffort.isEmpty ? "" : " · \(EffortText.label(bot.reasoningEffort))"
        return base + effort
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    // Switchable modes are buttons; where the capability contract cannot switch them they are plain saved values.
                    let planLabel = Label(isPlan ? String(localized: "Plan") : String(localized: "Plan オフ"),
                                          systemImage: isPlan ? "map.fill" : "map")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(isPlan ? BellTheme.violet : BellTheme.ink)
                    if canSelectModes && planSupported {
                        Button {
                            Task { await updateModes(interactionMode: isPlan ? "default" : "plan", runtimeMode: bot.runtimeMode) }
                        } label: {
                            planLabel
                                .padding(.horizontal, 10).padding(.vertical, 5)
                                .background(isPlan ? BellTheme.violet.opacity(0.18) : BellTheme.canvas, in: Capsule())
                                .overlay(Capsule().strokeBorder(isPlan ? BellTheme.violet : BellTheme.line))
                        }
                        .buttonStyle(.plain)
                        .disabled(busy)
                        .accessibilityIdentifier("seat-mode-plan-toggle")
                    } else {
                        planLabel.accessibilityIdentifier("seat-mode-plan-toggle")
                    }

                    let runtimeLabel = Label(isSupervised ? String(localized: "確認あり") : String(localized: "Turbo"),
                                             systemImage: isSupervised ? "hand.raised.fill" : "bolt.fill")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(isSupervised ? Color.orange : BellTheme.ink)
                    if canSelectModes {
                        Button {
                            Task { await updateModes(interactionMode: bot.interactionMode, runtimeMode: isSupervised ? "turbo" : "supervised") }
                        } label: {
                            runtimeLabel
                                .padding(.horizontal, 10).padding(.vertical, 5)
                                .background(isSupervised ? Color.orange.opacity(0.16) : BellTheme.mint.opacity(0.16), in: Capsule())
                                .overlay(Capsule().strokeBorder(isSupervised ? Color.orange : BellTheme.mint))
                        }
                        .buttonStyle(.plain)
                        .disabled(busy)
                        .accessibilityIdentifier("seat-mode-runtime-toggle")
                    } else {
                        runtimeLabel.accessibilityIdentifier("seat-mode-runtime-toggle")
                    }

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

                    if canInspect {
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
                }
                .padding(.horizontal, 2)
            }
            if let capabilityNotice {
                Text(capabilityNotice).accessibilityIdentifier("seat-capability-reason")
            } else if let capabilities, capabilities.seat.temporaryAvailability == .available {
                capabilityReason(String(localized: "モード変更"), operation: .modeSelection, routeError: modeUnavailable)
                capabilityReason(String(localized: "席の詳細"), operation: .inspection, routeError: inspectionUnavailable)
            }
            if !planSupported {
                Text("GrokはPlanモードに対応していません。")
                    .accessibilityIdentifier("seat-plan-unavailable")
            }
            if let modeNotice {
                Text(modeNotice).accessibilityIdentifier("seat-mode-result")
            }
        }
        .font(.caption2)
        .foregroundStyle(BellTheme.muted)
        .task(id: ReadTrigger(active: scenePhase == .active, online: bot.online, workState: bot.currentWork?.state,
                              connection: store.eventConnectionRevision)) {
            if scenePhase == .active { await readCapabilities() }
        }
        .sheet(isPresented: $showingModelSheet) {
            InlineModelPickerSheet(bot: bot)
                .environmentObject(store)
                .presentationDetents([.medium, .large])
        }
        .sheet(isPresented: $showingInspectSheet) {
            SeatInspectionSheet(bot: bot, canReconnect: isAvailable(.mcpControls)) {
                inspectionUnavailable = String(localized: "このBellTeamでは席の詳細を利用できません。")
            }
            .environmentObject(store)
            .presentationDetents([.medium, .large])
        }
    }

    private struct ReadTrigger: Equatable {
        let active: Bool
        let online: Bool
        let workState: String?
        let connection: Int
    }

    @ViewBuilder private func capabilityReason(_ label: String, operation: SeatCapabilities.Operation, routeError: String?) -> some View {
        if let routeError {
            Text(routeError)
        } else if let status = capabilities?.status(for: operation), status != .supported {
            Text("\(label)：\(status.title)")
        }
    }

    private func readCapabilities() async {
        capabilities = nil
        capabilityNotice = nil
        modeUnavailable = nil
        inspectionUnavailable = nil
        var delay = 1
        while !Task.isCancelled {
            do {
                let loaded: SeatCapabilities = try await store.api.get(ChatTarget.bot(bot.id).path + "/seat-capabilities")
                try Task.checkCancellation()
                guard loaded.schema == "bellteam.seat-capabilities.v1" else { throw BellAPIError.invalidResponse }
                capabilities = loaded
                capabilityNotice = nil
                return
            } catch {
                if Task.isCancelled { return }
                switch error {
                case BellAPIError.httpStatus(404, _, _):
                    capabilityNotice = String(localized: "このBellTeamでは席のモード変更と詳細を利用できません。")
                    return
                case _ where BellAPIError.isAuthenticationError(error):
                    store.requireLogin(for: error)
                    return
                default:
                    capabilityNotice = String(localized: "席で使える操作を再確認しています。\n\(error.localizedDescription)")
                }
                do { try await Task.sleep(for: .seconds(delay)) }
                catch { return }
                delay = min(delay * 2, 30)
            }
        }
    }

    private func updateModes(interactionMode: String, runtimeMode: String) async {
        busy = true
        modeNotice = nil
        defer { busy = false }
        do {
            let _: APIAcknowledgement = try await store.api.post(
                ChatTarget.bot(bot.id).path + "/seat-control",
                body: SeatControlSetModesRequest(interactionMode: interactionMode, runtimeMode: runtimeMode)
            )
            try await store.refresh()
            modeNotice = String(localized: "保存設定を読み直しました。稼働中の席への反映は「席の状態」で確認してください。")
        } catch BellAPIError.httpStatus(404, _, _) {
            modeUnavailable = String(localized: "このBellTeamでは席のモードを変更できません。")
        } catch {
            if BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
            modeNotice = BellAPIError.operationFailureMessage(error)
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
        catalog?.effortChoices(harness: bot.harness, model: model) ?? []
    }

    private var fastUnavailable: String? {
        guard let catalog else { return String(localized: "モデル候補を読み込めませんでした。") }
        return catalog.fastModeUnavailableReason(model: model)
    }

    private var canSave: Bool {
        guard let catalog, catalog.error == nil else { return false }
        let effortMatches = effort.isEmpty || availableEfforts.contains(effort)
        let retainsSavedModelAndFast = model == bot.model && fastMode == bot.fastMode
        let canEnableFast = !fastMode || fastUnavailable == nil || retainsSavedModelAndFast
        return effortMatches && canEnableFast
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("モデルと推論エフォート") {
                    if loading {
                        ProgressView()
                    } else {
                        Picker("モデル", selection: Binding(get: { model }, set: { next in
                            model = next
                            if !availableEfforts.contains(effort) { effort = "" }
                        })) {
                            Text("CLIの既定").tag("")
                            ForEach(catalog?.models ?? []) { item in
                                Text(item.label).tag(item.id)
                            }
                            if !model.isEmpty, !(catalog?.models.contains(where: { $0.id == model }) ?? false) {
                                Text("\(model)（現在の設定）").tag(model)
                            }
                        }
                        .disabled(catalog?.error != nil || catalog == nil)
                        .accessibilityIdentifier("seat-inline-model-picker")
                        if !availableEfforts.isEmpty || !effort.isEmpty {
                            Picker("エフォート", selection: $effort) {
                                Text(EffortText.label("")).tag("")
                                ForEach(availableEfforts, id: \.self) { level in
                                    Text(EffortText.label(level)).tag(level)
                                }
                                if !effort.isEmpty, !availableEfforts.contains(effort) {
                                    Text("\(EffortText.label(effort))（現在の設定）").tag(effort)
                                }
                            }
                            .accessibilityIdentifier("seat-inline-effort-picker")
                            if !effort.isEmpty, !availableEfforts.contains(effort) {
                                Text("このモデルで使えるエフォートを選んでください。")
                            }
                        }
                        Toggle("ファストモード", isOn: $fastMode)
                            .disabled(!fastMode && fastUnavailable != nil)
                            .accessibilityIdentifier("seat-inline-fast-toggle")
                        if let fastUnavailable { Text(fastUnavailable) }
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
                        .disabled(saving || loading || !canSave)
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
            errorText = catalog?.error?.message
        } catch {
            if BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
            errorText = error.localizedDescription
        }
    }

    private func save() async {
        saving = true
        errorText = nil
        defer { saving = false }
        do {
            let _: APIAcknowledgement = try await store.api.patch(
                ChatTarget.bot(bot.id).path,
                body: InlineModelPatchRequest(model: model, reasoningEffort: effort, fastMode: fastMode, originalFastMode: bot.fastMode)
            )
            try await store.refresh()
            dismiss()
        } catch {
            if BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
            errorText = BellAPIError.operationFailureMessage(error)
        }
    }
}

private struct SeatInspectionSheet: View {
    let bot: Bot
    let canReconnect: Bool
    let routeUnavailable: () -> Void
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
                Section("保存設定") {
                    LabeledContent("対話モード", value: bot.interactionMode == "plan" ? "Plan" : "標準")
                    LabeledContent("権限モード", value: bot.runtimeMode == "supervised" ? "確認あり" : "Turbo")
                    LabeledContent("モデル", value: bot.model.isEmpty ? String(localized: "CLIの既定") : bot.model)
                    LabeledContent("エフォート", value: EffortText.label(bot.reasoningEffort))
                }
                if let inspection {
                    Section("稼働中の席で確認した値") {
                        LabeledContent("ハーネス", value: inspection.harness ?? bot.harness)
                        LabeledContent("稼働状態", value: inspection.state ?? "unknown")
                        let unverified = String(localized: "未確認")
                        LabeledContent("実効モデル", value: inspection.effective?.model ?? unverified)
                            .accessibilityIdentifier("seat-effective-model")
                        LabeledContent("実効エフォート", value: inspection.effective?.effort.map(EffortText.label) ?? unverified)
                            .accessibilityIdentifier("seat-effective-effort")
                        LabeledContent("実効モード", value: inspection.effective?.mode ?? unverified)
                        LabeledContent("実効の承認方法", value: inspection.effective?.approvalLabel ?? unverified)
                            .accessibilityIdentifier("seat-effective-approval")
                    }
                    if let servers = inspection.mcpServers, !servers.isEmpty {
                        Section("席ローカル MCP") {
                            if !canReconnect || inspection.harness != "claude-machine" {
                                Text("この席ではMCPの再接続を利用できません。")
                            }
                            ForEach(servers) { server in
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(server.name).font(.body.weight(.medium))
                                        if let status = server.status {
                                            Text(status).font(.caption).foregroundStyle(BellTheme.muted)
                                        }
                                    }
                                    Spacer()
                                    if inspection.harness == "claude-machine" && canReconnect {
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
                        .disabled(loading)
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
        inspection = nil
        errorText = nil
        defer { loading = false }
        do {
            let loaded: SeatInspectionSnapshot = try await store.api.get(ChatTarget.bot(bot.id).path + "/seat-inspection")
            try Task.checkCancellation()
            guard loaded.schema == "bellteam.seat-inspection.v1" else { throw BellAPIError.invalidResponse }
            inspection = loaded
        } catch BellAPIError.httpStatus(404, _, _) {
            routeUnavailable()
            errorText = String(localized: "このBellTeamでは席の詳細を利用できません。")
        } catch {
            if BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
            errorText = error.localizedDescription
        }
    }

    private func reconnect(_ serverName: String) async {
        actionNotice = nil
        errorText = nil
        do {
            let _: APIAcknowledgement = try await store.api.post(
                ChatTarget.bot(bot.id).path + "/seat-control",
                body: SeatControlMcpRequest(type: "mcp_reconnect", serverName: serverName, enabled: nil)
            )
            actionNotice = String(localized: "\(serverName) に再接続を要求しました。")
            await load()
        } catch {
            errorText = error.localizedDescription
        }
    }
}
