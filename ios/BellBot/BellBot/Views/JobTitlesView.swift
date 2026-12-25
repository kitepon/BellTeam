import SwiftUI

/// 役職: the master list (at most 10) and the bots' pending change requests. The server computes diff and affected bots; this page only shows them.
/// A mismatch of baseVersion (409) re-reads both lists and says so, so nothing is overwritten.
struct JobTitlesPage: View {
    @EnvironmentObject private var store: AppStore
    @State private var titles: JobTitlesResponse?
    @State private var requests: [JobTitleRequest] = []
    @State private var error: String?
    /// A refused decision; kept apart from `error` because load() clears that one on every refresh.
    @State private var decisionError: String?
    @State private var notice: String?
    @State private var busy = false
    @State private var editing: JobTitleEdit?

    static let limit = 10

    var body: some View {
        SettingsCardPage(page: .jobTitles) {
            if let titles {
                SettingsMainButton(title: String(localized: "役職を追加"), identifier: "job-title-add") { editing = JobTitleEdit(title: nil, version: titles.version) }
                    .disabled(titles.titles.count >= Self.limit)
            }
        } content: {
            if let error { SettingsBanner(message: String(localized: "役職を読み込めませんでした。"), detail: error) }
            if let decisionError {
                SettingsBanner(message: String(localized: "操作を完了できませんでした。内容は「詳細」で確認できます。"), detail: decisionError)
                    .accessibilityIdentifier("job-title-decision-error")
            }
            if let notice { Text(notice).font(BellTheme.detailFont).foregroundStyle(BellTheme.success).frame(maxWidth: .infinity, alignment: .leading) }
            if !requests.isEmpty { requestsSection }
            if let titles {
                BellSectionHeader(String(localized: "役職（\(titles.titles.count)/\(Self.limit)）"))
                if titles.titles.isEmpty {
                    Text("まだ役職がありません。").font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).frame(maxWidth: .infinity, alignment: .leading)
                }
                ForEach(titles.titles) { title in
                    Button { editing = JobTitleEdit(title: title, version: titles.version) } label: {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(title.name).font(.headline)
                            if !title.rules.isEmpty { Text(title.rules).font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).lineLimit(3) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading).padding(16).bellCard()
                    }
                    .buttonStyle(.plain)
                }
            } else if error == nil {
                ProgressView()
            }
        }
        .task { await load() }
        .refreshable { await load() }
        .onReceive(store.jobTitleChanges) { Task { await load() } }
        .sheet(item: $editing) { edit in
            JobTitleEditor(edit: edit) { message in
                notice = message
                Task { await load() }
            }
            .environmentObject(store).bellEditorSheet()
        }
    }

    private var requestsSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                BellSectionHeader(String(localized: "申請（\(requests.count)）"))
                Spacer()
                if requests.count > 1 {
                    Button("まとめて却下", role: .destructive) { Task { await decideAll(approve: false) } }.disabled(busy)
                    Button("まとめて承認") { Task { await decideAll(approve: true) } }.disabled(busy).accessibilityIdentifier("job-title-approve-all")
                }
            }
            ForEach(requests) { request in
                VStack(alignment: .leading, spacing: 8) {
                    HStack { Text(request.requester.name).font(.headline); BellBadge(text: String(localized: "承認待ち"), tone: .violet) }
                    if !request.reason.isEmpty { Text(request.reason).font(BellTheme.detailFont).fixedSize(horizontal: false, vertical: true) }
                    ForEach(Array(request.diff.enumerated()), id: \.offset) { _, entry in
                        VStack(alignment: .leading, spacing: 2) {
                            Text(entry.name).font(.subheadline.weight(.semibold))
                            Text(entry.lines).font(.caption.monospaced()).fixedSize(horizontal: false, vertical: true)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    if !request.affectedBots.isEmpty {
                        BellSectionHeader(String(localized: "影響を受けるメンバー"))
                        ForEach(request.affectedBots) { bot in
                            Text("\(bot.name): \(bot.from?.name ?? "—") → \(bot.to?.name ?? "—")").font(BellTheme.detailFont)
                        }
                    }
                    HStack {
                        Button("却下", role: .destructive) { Task { await decide(request.id, approve: false) } }.buttonStyle(.bordered)
                        Button("承認") { Task { await decide(request.id, approve: true) } }.buttonStyle(.borderedProminent)
                            .accessibilityIdentifier("job-title-approve-\(request.id)")
                    }
                    .disabled(busy)
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(16).bellCard()
            }
        }
    }

    private func decide(_ id: String, approve: Bool) async {
        await run { try await store.api.decideJobTitleRequest(id, approve: approve) }
    }

    private func decideAll(approve: Bool) async {
        await run {
            let results = try await store.api.decideJobTitleRequests(requests.map(\.id), approve: approve)
            if let text = JobTitleDecisionResult.failureText(results) { throw JobTitleDecisionFailure(text: text) }
        }
    }

    private func run(_ work: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        decisionError = nil; notice = nil
        do { try await work(); notice = String(localized: "反映しました。") }
        catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { decisionError = BellAPIError.operationFailureMessage(error) }
        await load()
    }

    private func load() async {
        do {
            async let list = store.api.jobTitles()
            async let pending = store.api.jobTitleRequests()
            (titles, requests) = try await (list, pending)
            error = nil
        } catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            self.error = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/job-titles", method: "GET", observation: .read(error, retainedData: titles != nil))
        }
    }
}

private struct JobTitleDecisionFailure: LocalizedError { let text: String; var errorDescription: String? { text } }

struct JobTitleEdit: Identifiable {
    let id = UUID()
    let title: JobTitle?
    let version: Int
}

private struct JobTitleEditor: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    let edit: JobTitleEdit
    let onDone: (String) -> Void
    @State private var name: String
    @State private var rules: String
    @State private var error: String?
    @State private var busy = false
    @State private var confirmingDelete = false

    init(edit: JobTitleEdit, onDone: @escaping (String) -> Void) {
        self.edit = edit
        self.onDone = onDone
        _name = State(initialValue: edit.title?.name ?? "")
        _rules = State(initialValue: edit.title?.rules ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section { TextField("役職名", text: $name, prompt: BellTheme.prompt("役職名")).accessibilityIdentifier("job-title-name") }
                Section("ルール") { TextEditor(text: $rules).frame(minHeight: 220).accessibilityIdentifier("job-title-rules") }
                if let error { Section { Text(error).foregroundStyle(BellTheme.danger) } }
                if edit.title != nil {
                    Section { Button("この役職を削除", role: .destructive) { confirmingDelete = true } }
                }
            }
            .navigationTitle(edit.title == nil ? String(localized: "役職を追加") : String(localized: "役職を編集"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("キャンセル") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }.disabled(busy || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        .accessibilityIdentifier("job-title-save")
                }
            }
            .confirmationDialog("この役職を削除しますか？", isPresented: $confirmingDelete, titleVisibility: .visible) {
                Button("削除", role: .destructive) { Task { await remove() } }
            }
        }
    }

    private func save() async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        await submit(String(localized: "保存しました。")) {
            if let title = edit.title { try await store.api.updateJobTitle(title.id, name: trimmed, rules: rules, baseVersion: edit.version) }
            else { try await store.api.createJobTitle(name: trimmed, rules: rules, baseVersion: edit.version) }
        }
    }

    private func remove() async {
        guard let title = edit.title else { return }
        await submit(String(localized: "削除しました。")) { try await store.api.deleteJobTitle(title.id, baseVersion: edit.version) }
    }

    private func submit(_ done: String, _ work: () async throws -> Void) async {
        busy = true
        defer { busy = false }
        do { try await work(); onDone(done); dismiss() }
        catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { self.error = BellAPIError.operationFailureMessage(error) }
    }
}
