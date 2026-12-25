import SwiftUI

/// 常駐AIのメモリ制御（設定値と、コンテナの実メモリ上限の反映）。オーナーだけが使える。
struct MemoryBudgetView: View {
    @EnvironmentObject private var store: AppStore
    @State private var saved: MemoryBudgetRecord?
    @State private var values = MemoryBudgetValues(limitGb: nil, softPercent: 55, holdPercent: 70, idleMinutes: 10)
    @State private var container: ContainerMemoryInfo?
    @State private var containerGb = 20.0
    @State private var containerUnlimited = false
    @State private var operation: ContainerMemoryOperation?
    @State private var loading = true
    @State private var saving = false
    @State private var applying = false
    @State private var confirming = false
    @State private var reload = 0
    @State private var message: String?
    @State private var savedNotice = false

    private var edited: Bool { saved.map { $0.settings != values } ?? false }
    private var running: Bool { operation.map { !$0.isSettled } ?? false }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                SettingsIconTile(symbol: "memorychip", tint: .teal, side: 32)
                Text("メモリ制御").font(.headline).accessibilityAddTraits(.isHeader)
            }
            if let message { SettingsBanner(message: message) }
            if loading && saved == nil && message == nil {
                ProgressView("設定を読み込んでいます…").frame(maxWidth: .infinity, alignment: .leading)
            }
            if saved != nil { budget }
            if let container, container.supported { containerSection(container) }
            if saved == nil && !loading {
                Button("読み直す") { reload += 1 }.buttonStyle(.bordered)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
        .bellCard()
        .task(id: reload) { await load() }
        .task(id: operation?.requestId) { await follow() }
    }

    private var budget: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("常駐しているAIの数を、メモリの使用割合で抑えます。")
                .font(.subheadline).foregroundStyle(BellTheme.muted)
            Toggle("メモリの上限を指定する", isOn: Binding(
                get: { values.limitGb != nil },
                set: { values.limitGb = $0 ? (values.limitGb ?? 16) : nil }))
            if let limit = values.limitGb {
                Stepper(value: Binding(get: { limit }, set: { values.limitGb = $0 }),
                        in: MemoryBudgetValues.limitGbRange, step: 1) {
                    LabeledContent("上限", value: String(localized: "\(Int(limit)) GB")).foregroundStyle(.primary, BellTheme.muted)
                }
            } else {
                Text("上限なし：コンテナのメモリ上限に従います。").font(.footnote).foregroundStyle(BellTheme.muted)
            }
            Stepper(value: $values.softPercent, in: MemoryBudgetValues.softRange) {
                LabeledContent("早期休止", value: "\(values.softPercent)%").foregroundStyle(.primary, BellTheme.muted)
            }
            Stepper(value: $values.holdPercent, in: MemoryBudgetValues.holdRange) {
                LabeledContent("催促の保留", value: "\(values.holdPercent)%").foregroundStyle(.primary, BellTheme.muted)
            }
            Stepper(value: $values.idleMinutes, in: MemoryBudgetValues.idleRange) {
                LabeledContent("休止までの時間", value: String(localized: "\(values.idleMinutes) 分")).foregroundStyle(.primary, BellTheme.muted)
            }
            SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"),
                               busy: saving, identifier: "memory-budget-save") { Task { await save() } }
                .disabled(!edited || values.problem != nil || loading)
            if let problem = values.problem { Text(problem).foregroundStyle(BellTheme.warning).font(.footnote) }
            if savedNotice && !edited { Label("保存しました。", systemImage: "checkmark.circle.fill").foregroundStyle(BellTheme.success).font(.footnote) }
        }
        .disabled(saving)
    }

    private func containerSection(_ info: ContainerMemoryInfo) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Divider()
            Text("コンテナの実メモリ上限").font(.headline).accessibilityAddTraits(.isHeader)
            LabeledContent("現在", value: info.currentLimitGb.map { String(localized: "\(Int($0.rounded())) GB") } ?? String(localized: "上限なし")).foregroundStyle(.primary, BellTheme.muted)
            Toggle("上限なしにする", isOn: $containerUnlimited)
            if !containerUnlimited {
                Stepper(value: $containerGb, in: info.minGb...(info.maxGb ?? MemoryBudgetValues.limitGbRange.upperBound), step: 1) {
                    LabeledContent("変更後", value: String(localized: "\(Int(containerGb)) GB")).foregroundStyle(.primary, BellTheme.muted)
                }
            }
            Text("反映するとBellTeamが再起動します。起動に失敗した時は、元の上限へ自動で戻ります。")
                .font(.footnote).foregroundStyle(BellTheme.muted)
            SettingsMainButton(title: String(localized: "BellTeamを再起動して反映"), busyTitle: String(localized: "反映しています…"),
                               busy: applying || running, identifier: "memory-container-apply") { confirming = true }
                .disabled(applying || running || loading)
            if let operation { operationStatus(operation) }
        }
        .confirmationDialog("BellTeamを再起動しますか？", isPresented: $confirming, titleVisibility: .visible) {
            Button("再起動して反映", role: .destructive) { Task { await apply() } }
            Button("やめる", role: .cancel) {}
        } message: {
            Text("コンテナのメモリ上限を変えるため、BellTeamが再起動します。その間、AIとの会話は止まります。")
        }
    }

    @ViewBuilder private func operationStatus(_ op: ContainerMemoryOperation) -> some View {
        if op.succeeded {
            Label("メモリ上限を反映しました。", systemImage: "checkmark.circle.fill").foregroundStyle(BellTheme.success).font(.footnote)
        } else if op.phase == .failed {
            Label(String(localized: "反映できませんでした。\(op.error?.text ?? "")") + (op.rollback == "succeeded" ? String(localized: " 元の上限へ戻しました。") : ""),
                  systemImage: "exclamationmark.triangle.fill").foregroundStyle(BellTheme.danger).font(.footnote)
        } else {
            HStack(spacing: 8) { ProgressView(); Text(phaseText(op.phase)).font(.footnote).foregroundStyle(BellTheme.muted) }
        }
    }

    private func phaseText(_ phase: UpdateOperation.Phase) -> String {
        switch phase {
        case .preparing: String(localized: "準備しています…")
        case .applying: String(localized: "再起動しています…")
        case .reconnecting: String(localized: "再接続を待っています…")
        case .verifying: String(localized: "反映を確かめています…")
        case .completed, .failed, .unknown: String(localized: "状態を確認しています…")
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            let record = try await store.api.memoryBudget()
            saved = record
            values = record.settings
            message = nil
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
            message = error.localizedDescription
            return
        } catch {
            store.api.diagnostics.report(error, path: MemoryBudgetRecord.path, method: "GET", observation: .read(error, retainedData: saved != nil))
            message = describe(error)
            return
        }
        await loadContainer()
    }

    private func loadContainer() async {
        do {
            let info = try await store.api.containerMemory()
            container = info
            if let current = info.currentLimitGb {
                containerGb = min(max(current.rounded(), info.minGb), info.maxGb ?? .infinity)
                containerUnlimited = false
            } else { containerUnlimited = true }
            if !running { operation = info.operation }
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            container = nil
            store.api.diagnostics.report(error, path: ContainerMemoryInfo.path, method: "GET", observation: .read(error, retainedData: false))
        }
    }

    private func describe(_ error: Error) -> String {
        if case .httpStatus(let status, _, _)? = error as? BellAPIError {
            if status == 403 { return String(localized: "この設定を使うにはオーナーとしてログインしてください。") }
            if status == 404 || status == 503 { return String(localized: "このサーバーの版ではメモリ制御を設定できません。") }
        }
        return String(localized: "設定を読み込めませんでした。\n\(error.localizedDescription)")
    }

    private func save() async {
        guard !saving, edited, values.problem == nil else { return }
        saving = true
        defer { saving = false }
        message = nil
        savedNotice = false
        do {
            let record = try await store.api.updateMemoryBudget(MemoryBudgetUpdate(expectedRevision: saved?.revision, values: values))
            saved = record
            values = record.settings
            savedNotice = true
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            store.api.diagnostics.report(error, path: MemoryBudgetRecord.path, method: "PATCH", observation: .write)
            message = BellAPIError.operationFailureMessage(error)
            // 409や反映未確認(500)は、保存された値を読み直して見せる。
            if case .httpStatus(let status, _, _)? = error as? BellAPIError, status == 409 || status >= 500 {
                if let record = try? await store.api.memoryBudget() { saved = record; values = record.settings }
            }
        }
    }

    private func apply() async {
        guard !applying, !running else { return }
        applying = true
        defer { applying = false }
        message = nil
        do {
            operation = try await store.api.applyContainerMemory(ContainerMemoryApply(limitGb: containerUnlimited ? nil : containerGb))
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            store.api.diagnostics.report(error, path: MemoryBudgetRecord.path + "/apply-container", method: "POST", observation: .write)
            message = BellAPIError.operationFailureMessage(error)
            await loadContainer() // 結果が分からない時は、サーバーが持つ操作を読み直す。
        }
    }

    /// 反映が確定するまで操作を照会する。再起動で接続が切れる間は、上限付きの待ちで再試行を続ける。
    private func follow() async {
        guard let id = operation?.requestId, running else { return }
        var delay = 2.0
        while !Task.isCancelled {
            do { try await Task.sleep(for: .seconds(delay)) } catch { return }
            do {
                let next = try await store.api.containerMemoryOperation(id)
                operation = next
                delay = 2
                if next.isSettled { await loadContainer(); return }
            } catch let error where BellAPIError.isAuthenticationError(error) {
                store.requireLogin(for: error)
                return
            } catch {
                delay = min(delay * 2, 30)
            }
        }
    }
}
