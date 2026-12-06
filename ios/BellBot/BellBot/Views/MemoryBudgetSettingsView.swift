import SwiftUI

/// 詳細設定内のメモリ制御カード。
/// - ソフト上限（GB）・SOFT / HOLD 割合・アイドル休止時間は保存後すぐに反映。
/// - container-updater 対応環境では「コンテナに許すメモリ量を反映してBellTeamを再起動」から実 mem_limit も更新できる。
struct MemoryBudgetSettingsCard: View {
    @EnvironmentObject private var store: AppStore
    @State private var limitGbText = ""
    @State private var softPercent = 55
    @State private var holdPercent = 70
    @State private var idleMinutes = 10
    @State private var revision: String?
    @State private var containerInfo: ContainerMemoryInfo?
    @State private var activeOperation: ContainerMemoryOperation?
    @State private var loading = false
    @State private var saving = false
    @State private var applyingContainer = false
    @State private var confirmRestart = false
    @State private var errorText: String?
    @State private var statusText: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("メモリ管理")
                .font(.headline)

            if let info = containerInfo {
                VStack(alignment: .leading, spacing: 4) {
                    Text("現在のコンテナ上限: \(formatBytes(info.containerLimitBytes))")
                        .font(BellTheme.secondaryFont)
                        .foregroundStyle(.secondary)
                    if let hostTotal = info.hostTotalBytes {
                        Text("ホスト総メモリ: \(formatBytes(hostTotal))（設定可能範囲: \(info.minGb)〜\(info.maxGb ?? 1024) GB）")
                            .font(BellTheme.secondaryFont)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            if loading && store.memoryBudget == nil {
                ProgressView()
            } else if store.memoryBudget == nil {
                Text("このサーバー版ではメモリ設定を利用できません。")
                    .font(BellTheme.secondaryFont)
                    .foregroundStyle(.secondary)
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    HStack {
                        Text("BellTeamに許すメモリ量 (GB)")
                        Spacer()
                        TextField("未指定（上限に追従）", text: $limitGbText)
                            .multilineTextAlignment(.trailing)
                            .frame(maxWidth: 150)
                            #if os(iOS)
                            .keyboardType(.decimalPad)
                            #endif
                            .accessibilityIdentifier("memory-budget-limit-gb")
                    }

                    Stepper("早期休止しきい値 (SOFT): \(softPercent)%", value: $softPercent, in: 10...95)
                        .accessibilityIdentifier("memory-budget-soft")

                    Stepper("催促保留しきい値 (HOLD): \(holdPercent)%", value: $holdPercent, in: 15...99)
                        .accessibilityIdentifier("memory-budget-hold")

                    Stepper("通常時のアイドル休止: \(idleMinutes)分", value: $idleMinutes, in: 1...1440)
                        .accessibilityIdentifier("memory-budget-idle")

                    if softPercent >= holdPercent {
                        Text("早期休止の割合は、催促保留の割合より小さくしてください。")
                            .font(BellTheme.detailFont)
                            .foregroundStyle(.red)
                    }

                    HStack(spacing: 12) {
                        Button(saving ? "保存中…" : "設定を保存（即反映）") {
                            Task { await saveBudget() }
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(saving || applyingContainer || !isFormValid)
                        .accessibilityIdentifier("memory-budget-save")

                        if containerInfo?.supported == true {
                            Button(applyingContainer ? "再起動中…" : "コンテナ上限を反映してBellTeamを再起動") {
                                confirmRestart = true
                            }
                            .buttonStyle(.bordered)
                            .disabled(saving || applyingContainer || !isContainerLimitValid)
                            .accessibilityIdentifier("memory-budget-apply-container")
                        }
                    }
                }
            }

            if let op = activeOperation {
                operationStatusView(op)
            }
            if let statusText {
                Text(statusText)
                    .font(BellTheme.secondaryFont)
                    .foregroundStyle(.secondary)
            }
            if let errorText {
                SettingsBanner(message: errorText)
            }
        }
        .padding()
        .background(.background.secondary, in: RoundedRectangle(cornerRadius: 12))
        .task { await load() }
        .alert("BellTeamを再起動しますか？", isPresented: $confirmRestart) {
            Button("キャンセル", role: .cancel) {}
            Button("反映して再起動", role: .destructive) {
                Task { await applyContainerLimit() }
            }
        } message: {
            let label = parsedLimitGb.map { "\(formatGb($0)) GB" } ?? "無制限"
            Text("コンテナのメモリ上限を「\(label)」へ変更してBellTeamを再起動します。起動に失敗した場合は自動的に元の設定へ戻ります。")
        }
    }

    private var parsedLimitGb: Double? {
        let trimmed = limitGbText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return Double(trimmed)
    }

    private var isLimitInputValid: Bool {
        let trimmed = limitGbText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return true }
        guard let value = Double(trimmed), value.isFinite, value >= 1, value <= 1024 else { return false }
        return true
    }

    private var isFormValid: Bool {
        isLimitInputValid && softPercent < holdPercent
    }

    private var isContainerLimitValid: Bool {
        guard isLimitInputValid, let info = containerInfo, info.supported else { return false }
        guard let value = parsedLimitGb else { return true }
        let maxGb = Double(info.maxGb ?? 1024)
        return value >= Double(info.minGb) && value <= maxGb
    }

    private func applyRecord(_ record: MemoryBudgetRecord) {
        revision = record.revision
        limitGbText = record.settings.limitGb.map(formatGb) ?? ""
        softPercent = record.settings.softPercent
        holdPercent = record.settings.holdPercent
        idleMinutes = record.settings.idleMinutes
    }

    private func load() async {
        loading = true
        defer { loading = false }
        errorText = nil
        do {
            try await store.refreshSettings()
            if let record = store.memoryBudget {
                applyRecord(record)
            }
        } catch is CancellationError {
            return
        } catch {
            errorText = error.localizedDescription
        }
        do {
            let info = try await store.api.containerMemoryInfo()
            containerInfo = info
            activeOperation = info.operation
        } catch {
            // 旧サーバー等ではコンテナ上限変更APIが存在しないため無視してソフト予算のみ表示する。
        }
    }

    private func saveBudget() async {
        guard isFormValid else { return }
        saving = true
        errorText = nil
        statusText = nil
        defer { saving = false }
        let values = MemoryBudgetValues(
            limitGb: parsedLimitGb,
            softPercent: softPercent,
            holdPercent: holdPercent,
            idleMinutes: idleMinutes
        )
        do {
            let response = try await store.api.updateMemoryBudget(
                MemoryBudgetUpdate(expectedRevision: revision, settings: values)
            )
            store.memoryBudget = response.memoryBudget
            applyRecord(response.memoryBudget)
            statusText = "メモリ設定を保存しました（再起動なしで反映済み）。"
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func applyContainerLimit() async {
        guard isContainerLimitValid else { return }
        applyingContainer = true
        errorText = nil
        statusText = nil
        defer { applyingContainer = false }
        do {
            let started = try await store.api.applyContainerMemoryLimit(
                ContainerMemoryApplyRequest(limitGb: parsedLimitGb, confirmContainerRestart: true)
            )
            activeOperation = started
            statusText = "コンテナの再起動を開始しました。反映を確認しています…"
            await pollOperation(requestId: started.requestId)
        } catch {
            errorText = error.localizedDescription
        }
    }

    private func pollOperation(requestId: String) async {
        for _ in 0..<60 {
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            if Task.isCancelled { return }
            do {
                let op = try await store.api.containerMemoryOperation(requestId: requestId)
                activeOperation = op
                if op.isTerminal {
                    if let info = try? await store.api.containerMemoryInfo() {
                        containerInfo = info
                    }
                    statusText = op.phase == "completed"
                        ? "コンテナのメモリ上限を反映しました。"
                        : "反映に失敗しました（ロールバック: \(op.rollback)）。"
                    return
                }
            } catch {
                // 再起動直後の通信断は継続ポーリングする。
            }
        }
    }

    @ViewBuilder
    private func operationStatusView(_ op: ContainerMemoryOperation) -> some View {
        let target = op.limitGb.map { "\(formatGb($0)) GB" } ?? "無制限"
        VStack(alignment: .leading, spacing: 2) {
            Text("直近のコンテナ上限変更（\(target)）: \(op.phase)")
                .font(BellTheme.detailFont)
                .foregroundStyle(op.phase == "failed" ? .red : .secondary)
            if let err = op.error {
                Text("詳細: \(err) / ロールバック: \(op.rollback)")
                    .font(BellTheme.detailFont)
                    .foregroundStyle(.red)
            }
        }
    }

    private func formatGb(_ value: Double) -> String {
        value.rounded() == value ? String(Int(value)) : String(format: "%.1f", value)
    }

    private func formatBytes(_ bytes: Int64?) -> String {
        guard let bytes, bytes > 0 else { return "無制限" }
        let gb = Double(bytes) / Double(1024 * 1024 * 1024)
        return "\(formatGb(gb)) GB"
    }
}
