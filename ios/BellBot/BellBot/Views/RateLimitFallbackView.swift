import SwiftUI

struct RateLimitFallbackView: View {
    @EnvironmentObject private var store: AppStore
    let accounts: [HarnessAccounts]
    @State private var draft = RateLimitFallbackDraft()
    @State private var catalog: [String: HarnessModels] = [:]
    @State private var editor: Edit?
    @State private var loading = false
    @State private var reload = 0
    @State private var saving = false
    @State private var finished = false
    @State private var message: String?
    @State private var catalogFailed = false

    private struct Edit: Identifiable {
        let id = UUID()
        let index: Int?
        let pattern: RateLimitFallbackPattern
    }

    private var problem: String? {
        for (index, pattern) in draft.patterns.enumerated() {
            if let issue = pattern.problem(overlapping: draft.patterns.enumerated().filter({ $0.offset != index }).map(\.element)) {
                return issue
            }
        }
        return nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
                SettingsIconTile(symbol: "arrow.triangle.branch", tint: .indigo, side: 32)
                Text("利用制限時の切替（フォールバック）")
                    .font(.headline)
                    .accessibilityAddTraits(.isHeader)
            }
            if let message {
                SettingsBanner(message: message)
            }
            if (loading || draft.saved == nil) && message == nil {
                ProgressView("設定を読み込んでいます…").frame(maxWidth: .infinity, alignment: .leading)
            }
            if draft.needsReview {
                review
            } else if draft.saved != nil {
                patterns
            } else if message != nil {
                Button("読み直す") { reload += 1 }.buttonStyle(.bordered)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20)
        .bellCard()
        .task(id: reload) { await load(request: reload) }
        .sheet(item: $editor) { edit in
            RateLimitFallbackEditor(
                pattern: edit.pattern,
                others: draft.patterns.enumerated().filter { $0.offset != edit.index }.map(\.element),
                catalog: catalog,
                list: store.harnessList
            ) { pattern in
                if let index = edit.index { draft.patterns[index] = pattern }
                else { draft.patterns.append(pattern) }
            }
        }
        .onChange(of: draft.patterns) { _, _ in if draft.edited { finished = false } }
    }

    private var patterns: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("普段使うAIが利用制限に達したとき、上から順に切り替え先を試します。")
                .font(.subheadline).foregroundStyle(BellTheme.muted)
            HStack {
                Text("パターン").font(.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                Text("\(draft.patterns.count) / \(RateLimitFallbackPattern.limit)")
                    .font(.subheadline.monospacedDigit()).foregroundStyle(BellTheme.muted)
            }
            if draft.patterns.isEmpty {
                Text("パターンがありません。").foregroundStyle(BellTheme.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16).background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14))
            }
            ForEach(draft.patterns.indices, id: \.self) { index in
                let pattern = draft.patterns[index]
                let activeStep = draft.saved?.patterns.contains(pattern) == true ? pattern.activeStep(in: accounts, catalog: catalog) : nil
                RateLimitFallbackCard(pattern: pattern, catalog: catalog, list: store.harnessList, activeStep: activeStep) {
                    HStack(spacing: 12) {
                        Button("編集") { editor = Edit(index: index, pattern: pattern) }
                            .buttonStyle(.bordered)
                            .fixedSize()
                            .accessibilityLabel("パターン \(index + 1) を編集")
                        Menu {
                            Button("上へ移動", systemImage: "arrow.up") { draft.patterns.swapAt(index, index - 1) }
                                .disabled(index == 0)
                            Button("下へ移動", systemImage: "arrow.down") { draft.patterns.swapAt(index, index + 1) }
                                .disabled(index == draft.patterns.count - 1)
                            Button("削除", systemImage: "trash", role: .destructive) { draft.patterns.remove(at: index) }
                        } label: {
                            Image(systemName: "ellipsis.circle").font(.title3).padding(4)
                        }
                        .accessibilityLabel("パターン \(index + 1) の操作")
                    }
                }
            }
            Button("パターンを追加", systemImage: "plus") {
                editor = Edit(index: nil, pattern: .init(steps: [.new(home: true, list: store.harnessList)]))
            }
            .buttonStyle(.bordered)
            .disabled(draft.patterns.count >= RateLimitFallbackPattern.limit)

            if catalogFailed {
                Label("モデル候補を読み込めませんでした。", systemImage: "exclamationmark.triangle")
                Button("候補を読み直す") { Task { await loadCatalog() } }.disabled(loading)
            }

            Divider()
            SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"),
                               busy: saving, identifier: "fallback-save") {
                Task { await save() }
            }
            .disabled(draft.update == nil || problem != nil || loading)
            if let problem { Text(problem).foregroundStyle(BellTheme.warning).font(.footnote) }
            if finished { Label("保存しました。", systemImage: "checkmark.circle.fill").foregroundStyle(BellTheme.success).font(.footnote) }
        }
        .disabled(saving || loading)
    }

    private var review: some View {
        VStack(alignment: .leading, spacing: 14) {
            if let latest = draft.latest {
                Text("現在サーバーに保存されているパターン").font(.headline)
                if latest.patterns.isEmpty { Text("パターンがありません。").foregroundStyle(BellTheme.muted) }
                ForEach(latest.patterns.indices, id: \.self) { index in
                    let pattern = latest.patterns[index]
                    RateLimitFallbackCard(pattern: pattern, catalog: catalog, list: store.harnessList, activeStep: pattern.activeStep(in: accounts, catalog: catalog)) { EmptyView() }
                }
                DisclosureGroup("編集中のパターンを見る") {
                    if draft.patterns.isEmpty { Text("パターンがありません。") }
                    ForEach(draft.patterns.indices, id: \.self) { index in
                        RateLimitFallbackCard(pattern: draft.patterns[index], catalog: catalog, list: store.harnessList, activeStep: nil) { EmptyView() }
                    }
                }
                Button("サーバーの設定を使う") {
                    draft.use(latest)
                    message = nil
                }
                .buttonStyle(.bordered)
                Button("編集中の設定で上書きする") {
                    draft.keepDraft()
                    Task { await save() }
                }
                .buttonStyle(.borderedProminent)
            } else {
                Button("サーバーの設定を読み直す") { reload += 1 }
                    .buttonStyle(.bordered)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func load(request: Int) async {
        loading = true
        defer { if request == reload { loading = false } }
        async let models: Void = loadCatalog()
        var delay = 1.0
        while !Task.isCancelled {
            do {
                let record = try await store.api.rateLimitFallback()
                try Task.checkCancellation()
                let confirmedSave = draft.needsReview && draft.patterns == record.patterns
                draft.receive(record)
                finished = confirmedSave
                message = draft.needsReview
                    ? String(localized: "サーバーの設定が変わりました。保存済みの内容を確認して、使う設定を選んでください。")
                    : nil
                break
            } catch is CancellationError {
                break
            } catch let error where BellAPIError.isAuthenticationError(error) {
                store.requireLogin(for: error)
                message = error.localizedDescription
                break
            } catch {
                guard !Task.isCancelled else { break }
                store.api.diagnostics.report(error, path: RateLimitFallbackRecord.path, method: "GET", observation: .read(error, retainedData: draft.saved != nil))
                if case .httpStatus(let status, _, let trace) = error as? BellAPIError,
                   status == 404 || trace?.serverErrorCode == "RATE_LIMIT_FALLBACK_UNAVAILABLE" || status == 403 {
                    message = status == 403
                        ? String(localized: "この設定を使うにはオーナーとしてログインしてください。")
                        : String(localized: "このサーバーの版ではフォールバックを設定できません。")
                    break
                }
                let reason = error.localizedDescription
                message = String(localized: "設定を読み込めませんでした。再接続を待っています。\n\(reason)")
                do { try await Task.sleep(for: .seconds(delay)) }
                catch { break }
                delay = min(delay * 2, 30)
            }
        }
        await models
    }

    private func loadCatalog() async {
        do {
            let response: ModelsResponse = try await store.api.get("/api/models")
            try Task.checkCancellation()
            catalog = response.models
            catalogFailed = false
        } catch is CancellationError {
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            catalogFailed = true
            store.api.diagnostics.report(error, path: "/api/models", method: "GET", observation: .read(error, retainedData: !catalog.isEmpty))
        }
    }

    private func save() async {
        guard !saving, let update = draft.update, problem == nil else { return }
        saving = true
        defer { saving = false }
        message = nil
        finished = false
        do {
            let record = try await store.api.updateRateLimitFallback(update)
            draft.use(record)
            finished = true
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            store.api.diagnostics.report(error, path: RateLimitFallbackRecord.path, method: "PATCH", observation: .write)
            switch error as? BellAPIError {
            case .httpStatus(409, _, _):
                draft.requireReview()
                message = String(localized: "別の画面で設定が保存されました。入力は残っています。サーバーの設定を読み直してください。")
            case .httpStatus(400, _, let trace) where trace?.serverErrorCode == "RATE_LIMIT_FALLBACK_DUPLICATE_HOME":
                message = String(localized: "普段使うAIの条件が重なっています。モデルか思考の深さを変更してください。")
            case .httpStatus(400, _, _):
                message = String(localized: "保存できないパターンがあります。各パターンのモデルと思考の深さを確認してください。")
            default:
                if BellAPIError.operationResultUnconfirmed(error) { draft.requireReview() }
                message = BellAPIError.operationFailureMessage(error)
            }
        }
    }
}

private func fallbackStepTitle(_ index: Int) -> String {
    index == 0 ? String(localized: "普段使うAI") : String(localized: "切り替え先 \(index)")
}

private struct RateLimitFallbackCard<Actions: View>: View {
    let pattern: RateLimitFallbackPattern
    let catalog: [String: HarnessModels]
    let list: HarnessList?
    let activeStep: Int?
    @ViewBuilder var actions: Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(pattern.steps.indices, id: \.self) { index in
                if index > 0 { Divider() }
                let step = pattern.steps[index]
                let active = index == activeStep
                HStack(alignment: .top, spacing: 12) {
                    Image(systemName: index == 0 ? "sparkles" : "arrow.turn.down.right")
                        .foregroundStyle(index == 0 || active ? Color.accentColor : BellTheme.muted)
                        .frame(width: 20).accessibilityHidden(true)
                    let text = VStack(alignment: .leading, spacing: 3) {
                        Text(fallbackStepTitle(index))
                            .font(.caption.weight(.semibold)).foregroundStyle(BellTheme.muted)
                        Text(summary(step, home: index == 0)).font(.subheadline.weight(active ? .bold : .medium))
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityIdentifier(active ? "fallback-active-step" : "fallback-step")
                    if index == 0 {
                        // Buttons with long words (German) go under the step instead of squeezing its text.
                        ViewThatFits(in: .horizontal) {
                            HStack(alignment: .top, spacing: 12) { text; Spacer(minLength: 0); actions }
                            VStack(alignment: .leading, spacing: 8) { text; actions }
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    } else {
                        text
                        Spacer(minLength: 0)
                    }
                }
                .padding(active ? 8 : 0)
                .background(active ? Color.accentColor.opacity(0.12) : Color.clear, in: RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(active ? Color.accentColor : Color.clear))
            }
            if pattern.steps.count == 1 {
                Text("切り替え先なし").font(.footnote).foregroundStyle(BellTheme.muted).padding(.leading, 32)
            }
        }
        .padding(16)
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14))
    }

    private func summary(_ step: RateLimitFallbackStep, home: Bool) -> String {
        let model = catalog[step.harness.rawValue]?.models.first { $0.id == step.model }?.label ?? step.model
        let effort = step.reasoningEffort.map(EffortText.label)
            ?? (home ? String(localized: "すべての思考の深さ") : nil)
        return [step.harness.label(in: list), model, effort].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct RateLimitFallbackEditor: View {
    @Environment(\.dismiss) private var dismiss
    @State var pattern: RateLimitFallbackPattern
    let others: [RateLimitFallbackPattern]
    let catalog: [String: HarnessModels]
    let list: HarnessList?
    let apply: (RateLimitFallbackPattern) -> Void

    private var problem: String? { pattern.problem(overlapping: others) }

    var body: some View {
        NavigationStack {
            Form {
                ForEach(pattern.steps.indices, id: \.self) { index in
                    Section {
                        RateLimitFallbackPickers(step: $pattern.steps[index], home: index == 0, catalog: catalog, list: list)
                    } header: {
                        HStack {
                            Text(fallbackStepTitle(index))
                            Spacer()
                            if pattern.steps.count > 1 {
                                Menu {
                                    Button("上へ移動", systemImage: "arrow.up") { pattern.steps.swapAt(index, index - 1) }
                                        .disabled(index == 0 || (index == 1 && pattern.steps[0].harness == .geminiWeb))
                                    Button("下へ移動", systemImage: "arrow.down") { pattern.steps.swapAt(index, index + 1) }
                                        .disabled(index == pattern.steps.count - 1 || (index == 0 && pattern.steps[0].harness == .geminiWeb))
                                    Button("削除", systemImage: "trash", role: .destructive) { pattern.steps.remove(at: index) }
                                } label: {
                                    Image(systemName: "ellipsis.circle").font(.body).padding(.vertical, 4)
                                }
                                .accessibilityLabel("\(fallbackStepTitle(index)) の操作")
                            }
                        }
                    }
                }
                Section {
                    Button("切り替え先を追加", systemImage: "plus") { pattern.steps.append(.new(home: false, list: list)) }
                        .disabled(pattern.steps.count >= RateLimitFallbackPattern.stepLimit)
                    if let problem { Text(problem).foregroundStyle(BellTheme.warning).font(.footnote) }
                }
            }
            .navigationTitle("パターンを編集")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取り消す") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("適用") { apply(pattern); dismiss() }.disabled(problem != nil)
                }
            }
        }
        .interactiveDismissDisabled()
    }
}

private struct RateLimitFallbackPickers: View {
    @Binding var step: RateLimitFallbackStep
    let home: Bool
    let catalog: [String: HarnessModels]
    let list: HarnessList?

    private var models: [ModelChoice] { catalog[step.harness.rawValue]?.models ?? [] }
    private var efforts: [String] { models.first { $0.id == step.model }?.efforts ?? [] }

    var body: some View {
        Picker("CLI", selection: Binding(get: { step.harness }, set: {
            if step.harness != $0 { step = RateLimitFallbackStep(harness: $0) }
        })) {
            ForEach(RateLimitFallbackHarness.choices(home: home, catalog: catalog, current: step.harness, list: list), id: \.self) { choice in
                // Only an AI without a row in the server's list is marked retired.
                Text(list.map { $0.row(choice.rawValue) == nil } == true ? String(localized: "\(choice.label(in: list))（終了）") : choice.label(in: list)).tag(choice)
            }
        }
        Picker("モデル", selection: Binding(get: { step.model }, set: {
            if step.model != $0 {
                step.model = $0
                step.reasoningEffort = nil
            }
        })) {
            Text("選んでください").tag("")
            ForEach(models) { Text($0.label).tag($0.id) }
            if !step.model.isEmpty && !models.contains(where: { $0.id == step.model }) {
                Text("\(step.model)（保存済み）").tag(step.model)
            }
        }
        if models.isEmpty {
            Text("このCLIのモデル候補がありません。").font(.footnote).foregroundStyle(BellTheme.muted)
        }
        Picker("思考の深さ", selection: $step.reasoningEffort) {
            Text(home ? String(localized: "すべての思考の深さ") : String(localized: "指定なし")).tag(nil as String?)
            ForEach(efforts, id: \.self) { Text(EffortText.label($0)).tag(Optional($0)) }
            if let effort = step.reasoningEffort, !efforts.contains(effort) {
                Text("\(EffortText.label(effort))（保存済み）").tag(Optional(effort))
            }
        }
    }
}
