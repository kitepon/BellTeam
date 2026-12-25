import SwiftUI

/// チームの決まり: the rules text read as rules, with 編集する opening the full-text editor.
/// The text lives in SettingsHomeState (`GET /api/user-rules`), so the home row, this page and the editor share one value.
struct UserRulesPage: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var home: SettingsHomeState
    @State private var editing = false

    var body: some View {
        SettingsCardPage(page: .rules) {
            if home.rulesText != nil {
                SettingsMainButton(title: String(localized: "編集する"), identifier: "rules-edit") { editing = true }
            } else if home.rulesUnreadable {
                SettingsMainButton(title: String(localized: "読み直す"), identifier: "rules-reload") { Task { await home.loadRules() } }
            }
        } content: {
            if let text = home.rulesText { UserRulesDocumentView(document: UserRulesDocument.parse(text)) }
            else if !home.rulesUnreadable { ProgressView() }
        }
        .task { await home.loadRules() }
        .sheet(isPresented: $editing) { UserRulesEditor(initial: home.rulesText ?? "").environmentObject(store).environmentObject(home).bellEditorSheet() }
    }
}

private struct UserRulesDocumentView: View {
    let document: UserRulesDocument

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            if document.isEmpty {
                Text("まだ決まりがありません。「編集する」から書けます。").font(BellTheme.detailFont).foregroundStyle(BellTheme.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            // The text as written: each `SECTION <topic>` is a visible heading over its `RULE <id>` cards, and every clause keeps its badge.
            ForEach(Array(document.sections.enumerated()), id: \.offset) { _, section in
                VStack(alignment: .leading, spacing: 10) {
                    Text(verbatim: "SECTION \(section.topic)").font(.title3.weight(.semibold)).fixedSize(horizontal: false, vertical: true)
                    if let note = section.note {
                        Text(verbatim: note).font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).fixedSize(horizontal: false, vertical: true)
                    }
                    ForEach(Array(section.rules.enumerated()), id: \.offset) { _, rule in
                        VStack(alignment: .leading, spacing: 10) {
                            Text(verbatim: "RULE \(rule.id)").font(.headline).fixedSize(horizontal: false, vertical: true)
                            ForEach(Array(rule.clauses.enumerated()), id: \.offset) { _, clause in
                                HStack(alignment: .firstTextBaseline, spacing: 10) {
                                    BellBadge(text: clause.label, tone: clause.isProhibition ? .red : .violet)
                                    Text(verbatim: clause.text).font(BellTheme.detailFont).fixedSize(horizontal: false, vertical: true)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(16).bellCard()
                    }
                }
            }
            if !document.plainLines.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(document.plainLines.enumerated()), id: \.offset) { _, line in
                        Text(line).font(BellTheme.detailFont).frame(maxWidth: .infinity, alignment: .leading)
                    }
                }
                .padding(16).bellCard()
            }
        }
    }
}

/// The full-text editor: 保存 sends the whole text (`PUT /api/user-rules`); the result and a failure appear right under the button.
private struct UserRulesEditor: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var home: SettingsHomeState
    @Environment(\.dismiss) private var dismiss
    @State private var text: String
    @State private var saving = false
    @State private var errorText: String?

    init(initial: String) { _text = State(initialValue: initial) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SettingsSubHeader(symbol: SettingsPage.rules.symbol, tint: SettingsPage.rules.tint, title: String(localized: "チームの決まり"),
                                      line: String(localized: "全文を書き換えます。チーム全員が、あなたについて守る指示です。"))
                }
                .listRowBackground(Color.clear)
                Section {
                    // Locked while the PUT is pending: an edit after 保存 would not be in the sent text and would be lost on dismiss.
                    TextEditor(text: $text).frame(minHeight: 260)
                        .disabled(saving)
                        .accessibilityIdentifier("rules-text")
                } header: {
                    BellSectionHeader(String(localized: "決まりの全文"))
                } footer: { Group {
                    Text("チーム全員が、あなたについて守る指示です。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
                }
                Section {
                    SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"), busy: saving, identifier: "rules-save") { Task { await save() } }
                        .settingsButtonRow()
                    if let errorText { SettingsBanner(message: errorText) }
                }
            }
            .navigationTitle("チームの決まり")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarLeading) { Button("キャンセル") { dismiss() }.disabled(saving) } }
        }
    }

    private func save() async {
        saving = true
        errorText = nil
        defer { saving = false }
        do {
            let response: UserRulesResponse = try await store.api.put("/api/user-rules", body: UserRulesRequest(text: text))
            home.rulesSaved(response.text)
            dismiss()
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            errorText = String(localized: "決まりを保存できませんでした。入力は残っています。プロフィールには影響しません。\(BellAPIError.operationFailureMessage(error))")
            store.api.diagnostics.report(error, path: "/api/user-rules", method: "PUT", observation: .write)
        }
    }
}
