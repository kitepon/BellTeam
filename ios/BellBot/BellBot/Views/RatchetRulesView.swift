import SwiftUI

/// 禁止ルール: the built-in rules read-only and the custom rules as cards, with 編集する opening the full-text editor.
/// The state is this page's own (GET /api/ratchet-rules); the editor hands the saved result back, so no second read is needed.
struct RatchetRulesPage: View {
    @EnvironmentObject private var store: AppStore
    @State private var snapshot: RatchetRulesSnapshot?
    @State private var loadError: String?
    @State private var editing = false
    @State private var savedNotice = false

    var body: some View {
        SettingsCardPage(page: .ratchet) {
            if snapshot != nil {
                SettingsMainButton(title: String(localized: "編集する"), identifier: "ratchet-edit") { editing = true }
            } else if loadError != nil {
                SettingsMainButton(title: String(localized: "読み直す"), identifier: "ratchet-reload") { Task { await load() } }
            }
        } content: {
            if let loadError { SettingsBanner(message: String(localized: "禁止ルールを読み込めませんでした。"), detail: loadError) }
            if savedNotice {
                Label("保存しました。次のツール呼び出しから効きます。", systemImage: "checkmark.circle.fill")
                    .font(BellTheme.detailFont).foregroundStyle(BellTheme.success)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("ratchet-saved")
            }
            if let snapshot {
                RatchetRuleList(title: String(localized: "追加したルール"), rules: snapshot.custom.rules,
                                empty: String(localized: "まだ追加したルールがありません。「編集する」から書けます。"))
                RatchetRuleList(title: String(localized: "組み込みのルール（変更できません）"), rules: snapshot.builtin.rules, empty: String(localized: "ありません。"))
            } else if loadError == nil {
                ProgressView()
            }
        }
        .task { await load() }
        .sheet(isPresented: $editing) {
            if let snapshot {
                RatchetRulesEditor(initial: snapshot) { saved in
                    self.snapshot?.custom = .init(text: saved.text, rules: saved.rules, hash: saved.hash)
                    savedNotice = true
                }
                .environmentObject(store).bellEditorSheet()
            }
        }
    }

    private func load() async {
        loadError = nil
        do {
            snapshot = try await store.api.get("/api/ratchet-rules")
        } catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            loadError = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/ratchet-rules", method: "GET", observation: .read(error, retainedData: snapshot != nil))
        }
    }
}

private struct RatchetRuleList: View {
    let title: String
    let rules: [RatchetRule]
    let empty: String

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            BellSectionHeader(title)
            if rules.isEmpty {
                Text(empty).font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).frame(maxWidth: .infinity, alignment: .leading)
            }
            ForEach(rules, id: \.id) { rule in
                VStack(alignment: .leading, spacing: 8) {
                    Text(rule.say.isEmpty ? rule.id : rule.say).font(.headline).fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 8) {
                        BellBadge(text: rule.levelLabel, tone: rule.tone)
                        if !rule.when.isEmpty { BellBadge(text: rule.whenLabel, tone: .violet) }
                    }
                    if !rule.fix.isEmpty { Text(rule.fix).font(BellTheme.detailFont).fixedSize(horizontal: false, vertical: true) }
                    Text(rule.id).font(.caption).foregroundStyle(BellTheme.muted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16).bellCard()
            }
        }
    }
}

/// The full-text editor of the custom rules. 検査する asks the server without saving; 保存 sends the whole text with the hash it was read at.
/// A save that finds the text changed meanwhile (409) keeps the input and offers the latest text or an overwrite; a text that fails the check (422) shows its errors.
private struct RatchetRulesEditor: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var expect: String
    @State private var busy = false
    @State private var errors: [RatchetRuleError] = []
    @State private var checked: Int?
    @State private var latest: RatchetRulesSnapshot?
    @State private var errorText: String?
    let onSaved: (RatchetSavedText) -> Void

    init(initial: RatchetRulesSnapshot, onSaved: @escaping (RatchetSavedText) -> Void) {
        _text = State(initialValue: initial.custom.text)
        _expect = State(initialValue: initial.expect)
        self.onSaved = onSaved
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SettingsSubHeader(symbol: SettingsPage.ratchet.symbol, tint: SettingsPage.ratchet.tint, title: String(localized: "禁止ルール"),
                                      line: String(localized: "追加したルールの全文を書き換えます。空にすると追加したルールはなくなります。"))
                }
                .listRowBackground(Color.clear)
                Section {
                    // Locked while a request is pending: an edit after 保存 would not be in the sent text and would be lost on dismiss.
                    TextEditor(text: $text).frame(minHeight: 260).disabled(busy)
                        .font(.system(.body, design: .monospaced))
                        .autocorrectionDisabled().textInputAutocapitalization(.never)
                        .accessibilityIdentifier("ratchet-text")
                } header: {
                    BellSectionHeader(String(localized: "追加したルールの全文"))
                }
                Section {
                    Button { Task { await check() } } label: { Text(busy ? "確認しています…" : "検査する").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered).disabled(busy).accessibilityIdentifier("ratchet-check")
                        .settingsButtonRow()
                    SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"), busy: busy, identifier: "ratchet-save") { Task { await save() } }
                        .settingsButtonRow()
                    if let checked {
                        Label("問題ありません（\(checked)件のルール）", systemImage: "checkmark.circle.fill").font(BellTheme.detailFont).foregroundStyle(BellTheme.success)
                            .accessibilityIdentifier("ratchet-check-ok")
                    }
                    ForEach(errors) { error in
                        Label(error.sentence, systemImage: "exclamationmark.triangle.fill").font(BellTheme.detailFont).foregroundStyle(BellTheme.danger)
                            .accessibilityIdentifier("ratchet-error")
                    }
                    if let latest {
                        Text("保存しようとしている間に、ほかで追加したルールが書き換えられました。入力はそのまま残っています。").font(BellTheme.detailFont)
                            .accessibilityIdentifier("ratchet-conflict")
                        Button("最新の内容に置き換える") { text = latest.custom.text; expect = latest.expect; self.latest = nil }
                            .accessibilityIdentifier("ratchet-take-latest")
                        Button("入力した内容で上書きする") { expect = latest.expect; self.latest = nil }
                            .accessibilityIdentifier("ratchet-overwrite")
                    }
                    if let errorText { SettingsBanner(message: errorText) }
                }
            }
            .navigationTitle("禁止ルール")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarLeading) { Button("キャンセル") { dismiss() }.disabled(busy) } }
        }
    }

    private func check() async {
        await run(path: "/api/ratchet-rules/validate", method: "POST") {
            let result = try await store.api.validateRatchetRules(text)
            errors = result.errors
            checked = result.ok ? result.rules.count : nil
        }
    }

    private func save() async {
        await run(path: "/api/ratchet-rules", method: "PUT") {
            switch try await store.api.saveRatchetRules(text: text, expect: expect) {
            case .saved(let saved):
                onSaved(RatchetSavedText(text: text, rules: saved.rules, hash: saved.hash))
                dismiss()
            case .invalid(let found): errors = found
            case .conflict: latest = try await store.api.get("/api/ratchet-rules")
            }
        }
    }

    private func run(path: String, method: String, _ work: () async throws -> Void) async {
        busy = true
        errors = []; checked = nil; latest = nil; errorText = nil
        defer { busy = false }
        do { try await work() }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            errorText = String(localized: "禁止ルールの操作ができませんでした。入力は残っています。\(BellAPIError.operationFailureMessage(error))")
            store.api.diagnostics.report(error, path: path, method: method, observation: .write)
        }
    }
}

struct RatchetSavedText {
    let text: String
    let rules: [RatchetRule]
    let hash: String
}
