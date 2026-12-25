import SwiftUI

/// MCP: 商用標準 (read-only) and 個人用 (add / delete). The state is the server's (GET /api/mcp-servers); every write is followed by a read,
/// so the 同期 line always shows what the server says (docs/architecture/modules/apple/settings-and-profile.md).
struct McpInventoryPage: View {
    @EnvironmentObject private var store: AppStore
    @State private var inventory: McpInventory?
    @State private var loadError: String?
    @State private var adding = false
    @State private var deleting: McpInventory.Item?
    @State private var busy = false
    @State private var actionError: String?

    var body: some View {
        SettingsCardPage(page: .mcp) {
            if inventory != nil {
                SettingsMainButton(title: String(localized: "個人用MCPを追加"), busy: busy, identifier: "mcp-add") { adding = true }
            } else if loadError != nil {
                SettingsMainButton(title: String(localized: "読み直す"), identifier: "mcp-reload") { Task { await load() } }
            }
        } content: {
            if let loadError { SettingsBanner(message: String(localized: "MCPの一覧を読み込めませんでした。"), detail: loadError) }
            if let actionError { SettingsBanner(message: actionError).accessibilityIdentifier("mcp-error") }
            if let inventory {
                if inventory.sync.failed {
                    VStack(alignment: .leading, spacing: 8) {
                        SettingsBanner(message: String(localized: "AIの設定へ反映できませんでした。"), detail: inventory.sync.error)
                        Button("再同期") { Task { await resync() } }
                            .buttonStyle(.bordered).disabled(busy).accessibilityIdentifier("mcp-resync")
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                McpSection(title: String(localized: "商用標準（変更不可）"), items: inventory.commercial,
                           empty: String(localized: "ありません。"), busy: busy) { _ in }
                McpSection(title: String(localized: "個人用"), items: inventory.personal,
                           empty: String(localized: "まだ追加したMCPがありません。「個人用MCPを追加」から足せます。"), busy: busy) { deleting = $0 }
                Text("変更は、待機中の席と新しく起動する席へ自動で反映されます。gemini-webの席は、個人用MCPではなくクラウドの「@Bellteam Mcp」を使います。MCP本体の置き場はこの画面では扱いません。")
                    .font(.caption).foregroundStyle(BellTheme.muted).frame(maxWidth: .infinity, alignment: .leading)
            } else if loadError == nil {
                ProgressView()
            }
        }
        .task { await load() }
        .sheet(isPresented: $adding) {
            McpAddSheet { await write(path: "/api/mcp-servers", method: "POST", $0) }
                .environmentObject(store).bellEditorSheet()
        }
        .confirmationDialog("「\(deleting?.name ?? "")」を削除しますか？", isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible) {
            Button("削除", role: .destructive) {
                if let item = deleting { Task { _ = await write(path: "/api/mcp-servers/\(item.id)", method: "DELETE") { try await store.api.deleteMcpServer(item.id) } } }
                deleting = nil
            }
            Button("キャンセル", role: .cancel) { deleting = nil }
        } message: {
            Text("このMCPをすべてのAIの設定から外します。")
        }
    }

    private func resync() async {
        _ = await write(path: "/api/mcp-servers/sync", method: "POST") { try await store.api.resyncMcpServers() }
    }

    /// Runs one write; on success reads the list again. Returns the rejection words (nil = done) so the add sheet can keep its input and show them.
    private func write(path: String, method: String, _ work: () async throws -> McpWriteOutcome) async -> String? {
        busy = true; actionError = nil
        defer { busy = false }
        do {
            switch try await work() {
            case .done: await load(); return nil
            case .rejected(let words): return words
            }
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error); return nil }
        catch {
            let words = String(localized: "MCPの操作ができませんでした。\(BellAPIError.operationFailureMessage(error))")
            store.api.diagnostics.report(error, path: path, method: method, observation: .write)
            return words
        }
    }

    private func write(path: String, method: String, _ request: McpAddRequest) async -> String? {
        await write(path: path, method: method) { try await store.api.addMcpServer(request) }
    }

    private func load() async {
        loadError = nil
        do {
            inventory = try await store.api.get("/api/mcp-servers")
        } catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            loadError = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/mcp-servers", method: "GET", observation: .read(error, retainedData: inventory != nil))
        }
    }
}

private struct McpSection: View {
    let title: String
    let items: [McpInventory.Item]
    let empty: String
    let busy: Bool
    let onDelete: (McpInventory.Item) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            BellSectionHeader(title)
            if items.isEmpty {
                Text(empty).font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).frame(maxWidth: .infinity, alignment: .leading)
            }
            ForEach(items) { item in
                VStack(alignment: .leading, spacing: 8) {
                    Text(item.name).font(.headline).fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: 8) {
                        if let label = item.sourceLabel { BellBadge(text: label, tone: .orange) }
                        if !item.transport.isEmpty { BellBadge(text: item.transport, tone: .gray) }
                        if item.status == "active" { BellBadge(text: String(localized: "有効"), tone: .green) }
                        else if !item.status.isEmpty { BellBadge(text: item.status, tone: .orange) }
                    }
                    if !item.summary.isEmpty { Text(item.summary).font(BellTheme.detailFont).fixedSize(horizontal: false, vertical: true) }
                    if !item.envKeys.isEmpty { Text("環境変数: \(item.envKeys.joined(separator: ", "))").font(.caption).foregroundStyle(BellTheme.muted) }
                    if !item.headerKeys.isEmpty { Text("ヘッダー: \(item.headerKeys.joined(separator: ", "))").font(.caption).foregroundStyle(BellTheme.muted) }
                    Text(item.id).font(.caption).foregroundStyle(BellTheme.muted)
                    if item.editable {
                        Button("削除", role: .destructive) { onDelete(item) }
                            .buttonStyle(.bordered).disabled(busy).accessibilityIdentifier("mcp-delete-\(item.id)")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16).bellCard()
                .accessibilityIdentifier("mcp-row-\(item.id)")
            }
        }
    }
}

/// The add form. A rejection (409 id taken, 422 input) keeps every field and shows the reason; the sheet closes only on a done write.
private struct McpAddSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var form = McpAddForm()
    @State private var busy = false
    @State private var problem: String?
    let submit: (McpAddRequest) async -> String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    SettingsSubHeader(symbol: SettingsPage.mcp.symbol, tint: SettingsPage.mcp.tint, title: String(localized: "個人用MCPを追加"),
                                      line: String(localized: "あなたのBellTeamだけで使うMCPを足します。"))
                }
                .listRowBackground(Color.clear)
                Section {
                    TextField("ID（小文字・数字・- _）", text: $form.id, prompt: BellTheme.prompt("ID（小文字・数字・- _）")).accessibilityIdentifier("mcp-field-id")
                    TextField("表示名", text: $form.name, prompt: BellTheme.prompt("表示名")).accessibilityIdentifier("mcp-field-name")
                    Picker("つなぎ方", selection: $form.transport) {
                        Text("stdio（コマンド）").tag("stdio")
                        Text("http（URL）").tag("http")
                    }
                    .pickerStyle(.segmented).accessibilityIdentifier("mcp-field-transport")
                }
                .autocorrectionDisabled().textInputAutocapitalization(.never).disabled(busy)
                if form.transport == "http" {
                    Section {
                        TextField("URL（https://…）", text: $form.url, prompt: BellTheme.prompt("URL（https://…）")).keyboardType(.URL).accessibilityIdentifier("mcp-field-url")
                        TextEditor(text: $form.headers).frame(minHeight: 70).accessibilityIdentifier("mcp-field-headers")
                    } header: { BellSectionHeader(String(localized: "URLとヘッダー")) } footer: { Group { Text("ヘッダーは「名前: 値」を1行ずつ（省略できます）。") }.foregroundStyle(BellTheme.muted) }
                        .autocorrectionDisabled().textInputAutocapitalization(.never).disabled(busy)
                } else {
                    Section {
                        TextField("コマンド", text: $form.command, prompt: BellTheme.prompt("コマンド")).accessibilityIdentifier("mcp-field-command")
                        TextEditor(text: $form.args).frame(minHeight: 70).accessibilityIdentifier("mcp-field-args")
                    } header: { BellSectionHeader(String(localized: "コマンドと引数")) } footer: { Group { Text("引数は1行に1つ書きます（省略できます）。") }.foregroundStyle(BellTheme.muted) }
                        .autocorrectionDisabled().textInputAutocapitalization(.never).disabled(busy)
                    Section {
                        TextEditor(text: $form.env).frame(minHeight: 70).accessibilityIdentifier("mcp-field-env")
                    } header: { BellSectionHeader(String(localized: "環境変数")) } footer: { Group { Text("「KEY=値」を1行ずつ（省略できます）。") }.foregroundStyle(BellTheme.muted) }
                        .autocorrectionDisabled().textInputAutocapitalization(.never).disabled(busy)
                }
                Section {
                    SettingsMainButton(title: String(localized: "追加"), busyTitle: String(localized: "追加しています…"), busy: busy || !form.canSend, identifier: "mcp-submit") { Task { await send() } }
                        .settingsButtonRow()
                    if let problem { SettingsBanner(message: problem).accessibilityIdentifier("mcp-add-error") }
                }
            }
            .font(.body)
            .navigationTitle("個人用MCPを追加")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarLeading) { Button("キャンセル") { dismiss() }.disabled(busy) } }
        }
    }

    private func send() async {
        let request: McpAddRequest
        do { request = try form.request() }
        catch McpAddForm.Failure.env(let line) { problem = String(localized: "環境変数の\(line)行目は「KEY=値」の形にしてください。"); return }
        catch McpAddForm.Failure.header(let line) { problem = String(localized: "ヘッダーの\(line)行目は「名前: 値」の形にしてください。"); return }
        catch { problem = error.localizedDescription; return }
        busy = true; problem = nil
        defer { busy = false }
        if let words = await submit(request) { problem = words } else { dismiss() }
    }
}
