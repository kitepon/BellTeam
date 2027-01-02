import SwiftUI

/// Today's list, used when the server gives none (an older server refuses other AIs).
let backgroundAgentHarnesses = ["codex", "claude", "grok", "cursor"]

/// The effort in plain words for the settings screens (an effort the app does not know is shown as sent).
enum EffortText {
    static func label(_ effort: String) -> String {
        switch effort {
        case "": String(localized: "CLIの既定")
        case "low": String(localized: "低")
        case "medium": String(localized: "中")
        case "high": String(localized: "高")
        case "xhigh": String(localized: "最高")
        default: effort
        }
    }
}

/// 保存できる組合せかを、モデル候補だけから判定する。候補に無い値を別の値で埋めない。
struct BackgroundAgentChoices {
    let catalog: [String: HarnessModels]

    func models(for harness: String) -> [ModelChoice] { catalog[harness]?.models ?? [] }

    func efforts(harness: String, model: String) -> [String] {
        models(for: harness).first { $0.id == model }?.efforts ?? []
    }

    func problem(for selection: BackgroundAgentSelection) -> String? {
        guard let listed = catalog[selection.harness] else { return String(localized: "モデル候補を読み込めませんでした。") }
        if let error = listed.error { return error.message }
        if selection.model.isEmpty { return String(localized: "モデルを選んでください。") }
        guard let choice = listed.models.first(where: { $0.id == selection.model }) else {
            return String(localized: "保存されているモデルは現在の候補にありません。選び直してください。")
        }
        if choice.efforts.isEmpty { return selection.reasoningEffort.isEmpty ? nil : String(localized: "このモデルは思考の深さを指定できません。") }
        return choice.efforts.contains(selection.reasoningEffort) ? nil : String(localized: "このモデルで使える思考の深さを選んでください。")
    }
}

/// 仕事の要約を書くAI: its own settings item; the page is this editor under the item's head.
struct BackgroundAgentEditor: View {
    @EnvironmentObject private var store: AppStore
    @State private var catalog: [String: HarnessModels] = [:]
    @State private var loading = true
    @State private var saving = false
    @State private var revision: String?
    @State private var harness = "codex"
    @State private var model = ""
    @State private var effort = ""
    @State private var errorText: String?
    @State private var savedText: String?
    @State private var trialTerms: String?

    private var choices: BackgroundAgentChoices { BackgroundAgentChoices(catalog: catalog) }
    private var draft: BackgroundAgentSelection { BackgroundAgentSelection(harness: harness, model: model, reasoningEffort: effort) }
    private var modelEfforts: [String] { choices.efforts(harness: harness, model: model) }

    /// "Codex · GPT-6-Luna · 高": the CLI by name, the model by display name, the effort in words.
    private func summary(_ selection: BackgroundAgentSelection) -> String {
        let cli = HarnessList.name(selection.harness, in: store.harnessList)
        let model = choices.models(for: selection.harness).first { $0.id == selection.model }?.label ?? selection.model
        return [cli, model, EffortText.label(selection.reasoningEffort)].joined(separator: " · ")
    }

    var body: some View {
        Form {
            Section { SettingsPageHeader(page: .summary) }.listRowBackground(Color.clear)
            if loading {
                ProgressView("モデル候補を読み込んでいます…")
            } else if store.backgroundAgent == nil {
                Text("このサーバーの版では設定できません。")
            } else {
                Section {
                    if let notice = store.backgroundAgentNotice {
                        Text(notice).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.warning)
                            .accessibilityIdentifier("background-agent-notice")
                    }
                    Picker("CLI", selection: Binding(get: { harness }, set: { harness = $0; model = ""; effort = "" })) {
                        ForEach(HarnessList.options(store.harnessList, use: .background, today: backgroundAgentHarnesses, saved: harness)) { Text($0.label).tag($0.id) }
                    }
                    Picker("モデル", selection: Binding(get: { model }, set: { next in
                        model = next
                        if !choices.efforts(harness: harness, model: next).contains(effort) { effort = "" }
                    })) {
                        Text("選んでください").tag("")
                        ForEach(choices.models(for: harness)) { Text($0.label).tag($0.id) }
                        if !model.isEmpty && !choices.models(for: harness).contains(where: { $0.id == model }) {
                            Text("\(model)（現在の候補にありません）").tag(model)
                        }
                    }
                    Picker("思考の深さ", selection: $effort) {
                        if modelEfforts.isEmpty { Text("CLIの既定（思考の深さ指定なし）").tag("") }
                        else { Text("選んでください").tag("") }
                        ForEach(modelEfforts, id: \.self) { Text(EffortText.label($0)).tag($0) }
                        if !effort.isEmpty && !modelEfforts.contains(effort) {
                            Text("\(EffortText.label(effort))（現在の候補にありません）").tag(effort)
                        }
                    }
                } footer: { Group {
                    Text("保存しても、要約がすぐ作られるとは限りません。要約の状態はメンバー一覧で確かめてください。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
                }
                // Work summaries send every member's conversation to this AI, so the trial's terms stand beside the choice.
                if model.hasPrefix("google-ai-plan/") {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            Label("仕事の要約にこのモデルを使うと、全メンバーの会話が、お試し枠の条件でGoogleに送られます。", systemImage: "exclamationmark.triangle.fill")
                                .foregroundStyle(BellTheme.warning)
                            if let trialTerms { Text(trialTerms).foregroundStyle(BellTheme.ink) }
                        }
                        .font(.footnote)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("background-agent-trial-terms")
                    }
                }
                // The one prominent button; what happened to it is written right under it.
                Section {
                    SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"), busy: saving, identifier: "background-agent-save") { Task { await save() } }
                        .disabled(choices.problem(for: draft) != nil)
                        .settingsButtonRow()
                    if let problem = choices.problem(for: draft) {
                        Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(BellTheme.warning)
                    }
                    if let saved = store.backgroundAgent?.selection, saved != draft {
                        Text("保存されている設定：\(summary(saved))").font(.footnote).foregroundStyle(BellTheme.muted)
                    }
                    if let savedText { Label(savedText, systemImage: "checkmark.circle.fill").font(.footnote).foregroundStyle(BellTheme.success) }
                    if let errorText {
                        Label(errorText, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(BellTheme.danger)
                        Button("再読み込み") { Task { await load() } }.disabled(loading)
                    }
                }
            }
            if !loading && store.backgroundAgent == nil, let errorText {
                Section {
                    Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger)
                    Button("再読み込み") { Task { await load() } }.disabled(loading)
                }
            }
            RelocatedFeatureFormSection(header: String(localized: "振り分け専用 AI"), featureID: "routing")
        }
        .navigationTitle("チーム補助AI")
        .settingsSubPage()
        .task { await load() }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            try await store.refreshSettings()
            let response: ModelsResponse = try await store.api.get("/api/models")
            catalog = response.models
            let record = store.backgroundAgent
            revision = record?.revision
            if let selection = record?.selection {
                harness = selection.harness; model = selection.model; effort = selection.reasoningEffort
            } else {
                harness = HarnessList.preselected(harness, use: .background, in: store.harnessList)
            }
            // Without this answer the app's own sentence still stands.
            if let accounts: HarnessAuthenticationsResponse = try? await store.api.get("/api/harness-auth") {
                trialTerms = accounts.harnesses.first { $0.id == "opencode" }?.startTerms
            }
            errorText = nil
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            errorText = error.localizedDescription
            store.api.diagnostics.report(error, path: "/api/settings", method: "GET", observation: .read(error, retainedData: store.backgroundAgent != nil))
        }
    }

    private func save() async {
        saving = true
        defer { saving = false }
        errorText = nil
        savedText = nil
        do {
            let response = try await store.api.updateBackgroundAgent(BackgroundAgentUpdate(expectedRevision: revision, selection: draft))
            store.backgroundAgent = response.backgroundAgent
            revision = response.backgroundAgent.revision
            savedText = String(localized: "保存しました。")
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            errorText = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/settings/backgroundAgent", method: "PATCH", observation: .write)
            // 他画面の保存（409）や、保存済みで反映だけ未確認（500）では、保存された値を読み直して見せる。入力中の選択は残す。
            if case .httpStatus(let status, _, _) = error as? BellAPIError, status == 409 || status >= 500 {
                try? await store.refreshSettings()
                revision = store.backgroundAgent?.revision
            }
        }
    }
}
