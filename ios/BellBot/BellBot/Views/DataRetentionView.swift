import SwiftUI

/// 古いデータ: what happens to data past its period. The answer of GET /api/retention lives in SettingsHomeState,
/// which also decides whether the entry exists; this page keeps only the unsaved edits.
struct DataRetentionPage: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var home: SettingsHomeState
    @State private var draft: RetentionPolicy?
    /// "delete", "nas", "drive"; empty while nothing is chosen (the saved file could not be read).
    @State private var choice = ""
    @State private var server = ""
    @State private var port = ""
    @State private var share = ""
    @State private var folder = ""
    @State private var user = ""
    @State private var password = ""
    @StateObject private var writing = StateMachineRunner("retention-write.machine.json")
    private var busy: Bool { writing.isIn("writing") }
    @State private var errorText: String?
    @State private var savedNotice = false

    var body: some View {
        SettingsCardPage(page: .retention) {
            if home.retention != nil {
                SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"), busy: busy, identifier: "retention-save") {
                    Task { await save() }
                }
                .disabled(choice.isEmpty)
            } else if home.retentionFailed {
                SettingsMainButton(title: String(localized: "読み直す"), identifier: "retention-reload") { Task { await home.loadRetention() } }
            }
        } content: {
            if let errorText { SettingsBanner(message: errorText) }
            if savedNotice {
                Label("保存しました。", systemImage: "checkmark.circle.fill")
                    .font(BellTheme.detailFont).foregroundStyle(BellTheme.success)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if let status = home.retention {
                if status.waiting == "no_choice" {
                    SettingsBanner(message: String(localized: "方式を選んで保存するまで、何も消しません。"))
                }
                choiceCard(status)
                if choice == "nas" { nasCard(status.destinations["nas"]) }
                if choice == "drive" { driveCard(status.destinations["drive"]) }
                daysCard
                if let run = status.lastRun { lastRunCard(run) }
            } else if home.retentionFailed {
                SettingsBanner(message: String(localized: "古いデータの設定を読み込めませんでした。"))
            } else {
                ProgressView().frame(maxWidth: .infinity).accessibilityIdentifier("retention-loading")
            }
        }
        .task {
            await home.loadRetention()
            adopt()
        }
        .onChange(of: home.retention?.policy) { _, _ in adopt() }
        // A waiting Google sign-in finishes on another screen; read until it does.
        .task(id: home.retention?.destinations["drive"]?.signIn) {
            while !Task.isCancelled, home.retention?.destinations["drive"]?.signIn != nil {
                try? await Task.sleep(for: .seconds(5))
                if !Task.isCancelled { await home.loadRetention() }
            }
        }
    }

    private func choiceCard(_ status: RetentionStatus) -> some View {
        card(String(localized: "期間を過ぎたデータ")) {
            choiceRow("delete", title: String(localized: "消す"))
            choiceRow("nas", title: String(localized: "NASへ移す"))
            if status.destinations["drive"] != nil { choiceRow("drive", title: String(localized: "Google Driveへ移す")) }
            if choice == "delete", status.waiting != "no_choice" {
                note(String(localized: "期間より古いデータは消します。元に戻せません。"))
            } else if !choice.isEmpty, choice != "delete" {
                note(String(localized: "期間より古いデータは保存先へコピーし、確認してからこのサーバーから消します。「コピーせずに消すもの」は保存先へ移さず削除します。保存先を開ける人は中身を読めます。保存先のコピーが唯一の控えになることがあります。認証の監査記録（呼び出し元、項目名、フォルダ、APIのパス。秘密の値は含みません）も保存先へコピーします。"))
            }
        }
    }

    private func choiceRow(_ value: String, title: String) -> some View {
        Button {
            choice = value
            savedNotice = false
        } label: {
            HStack {
                Text(title).foregroundStyle(BellTheme.ink)
                Spacer()
                Image(systemName: choice == value ? "largecircle.fill.circle" : "circle")
                    .foregroundStyle(choice == value ? BellTheme.violet : BellTheme.muted)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(choice == value ? .isSelected : [])
        .accessibilityIdentifier("retention-choice-\(value)")
    }

    private var daysCard: some View {
        card(String(localized: "残す期間")) {
            ForEach(RetentionGroup.groups(deleting: choice == "delete", days: draft?.days ?? [:]), id: \.fate) { group in
                Text(groupTitle(group.fate))
                    .font(BellTheme.detailFont.weight(.semibold)).foregroundStyle(BellTheme.ink)
                    .accessibilityAddTraits(.isHeader)
                ForEach(group.kinds, id: \.self) { periodRow($0, fate: group.fate) }
            }
        }
    }

    private func periodRow(_ kind: String, fate: RetentionGroup.Fate) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            // A menu picker hides its own title outside a Form.
            LabeledContent(kindTitle(kind)) {
                Picker(kindTitle(kind), selection: Binding(
                    get: { draft?.days[kind] ?? RetentionPeriod(days: nil) },
                    set: { draft?.days[kind] = $0; savedNotice = false })) {
                    ForEach(RetentionPeriod.choices, id: \.self) { Text($0.label).tag($0) }
                }
                .labelsHidden()
                .disabled(fate == .untouched)
                .accessibilityIdentifier("retention-days-\(kind)")
            }
            if kind == "lattice" { note(String(localized: "期間を過ぎた完了済みの工程は、詳細とメモを外します。題名と日付は残ります。工程表のGit履歴にある控えは残ります。")) }
            if kind == "chat" { note(String(localized: "古い会話の履歴は画面に表示されなくなります。")) }
            if kind == "workdirs" {
                note(fate == .untouched
                    ? String(localized: "「消す」を選んでいる間は、作業フォルダには手を付けません。")
                    : String(localized: "使っていない作業フォルダは保存先へ移します。必要になったらBotが戻します。"))
            }
            if kind == "projects" { note(String(localized: "また作れるので、控えは取りません。")) }
            if kind == "throughline" {
                Text("退避せずに消します。期間を過ぎた古い作業セッションの記録（やり取りの本文・要約・道具の入出力・控え）をまとめて消します。進行中のセッション、BellTeamの会話画面の履歴、長期メモリ・ナレッジは残ります。")
                    .font(BellTheme.detailFont).foregroundStyle(BellTheme.danger).fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("retention-throughline-warning")
            }
        }
    }

    private func groupTitle(_ fate: RetentionGroup.Fate) -> String {
        switch fate {
        case .moved: String(localized: "保存先へ移すもの")
        case .deletedWithoutCopy: String(localized: "コピーせずに消すもの")
        case .deleted: String(localized: "消すもの")
        case .untouched: String(localized: "対象外（消しません）")
        }
    }

    private func nasCard(_ saved: RetentionDestination?) -> some View {
        card("NAS") {
            destinationState(saved)
            field(String(localized: "サーバー"), text: $server)
            field(String(localized: "ポート（省略可）"), text: $port).keyboardType(.numberPad)
            field(String(localized: "共有名"), text: $share)
            field(String(localized: "フォルダ"), text: $folder)
            field(String(localized: "ユーザー名"), text: $user)
            labelled(String(localized: "パスワード")) {
                SecureField("", text: $password)
                    .textFieldStyle(.roundedBorder).textContentType(.password)
                    .accessibilityLabel(String(localized: "パスワード"))
                    .accessibilityIdentifier("retention-nas-password")
            }
            Button(busy ? String(localized: "接続しています…") : String(localized: "NASに接続")) {
                let request = RetentionNASRequest(server: server, port: Int(port), share: share, folder: folder, user: user, password: password)
                Task { await connect(request) }
            }
            .buttonStyle(.bordered)
            .disabled(busy || server.isEmpty || share.isEmpty || user.isEmpty || password.isEmpty)
            .accessibilityIdentifier("retention-nas-connect")
        }
    }

    private func driveCard(_ saved: RetentionDestination?) -> some View {
        card("Google Drive") {
            destinationState(saved)
            if let signIn = saved?.signIn {
                Text(signIn.userCode).font(.title2.monospaced().bold()).textSelection(.enabled)
                if let url = URL(string: signIn.verificationUrl) { Link(signIn.verificationUrl, destination: url) }
                note(String(localized: "このページを開いて、上のコードを入力してください。"))
            }
            Button(String(localized: "Google Driveにサインイン")) { Task { await connect(RetentionDriveRequest()) } }
                .buttonStyle(.bordered)
                .disabled(busy)
                .accessibilityIdentifier("retention-drive-sign-in")
        }
    }

    @ViewBuilder private func destinationState(_ saved: RetentionDestination?) -> some View {
        if let saved {
            if saved.ready {
                Label("接続できています", systemImage: "checkmark.circle.fill").font(BellTheme.detailFont).foregroundStyle(BellTheme.success)
            } else if let reason = saved.reason {
                note(RetentionReason.text(reason))
            }
        }
    }

    private func lastRunCard(_ run: RetentionStatus.Run) -> some View {
        card(String(localized: "前回の実行")) {
            if let at = run.lastRunAt.flatMap(LatticeTime.date) {
                LabeledContent(String(localized: "日時"), value: at.formatted(date: .abbreviated, time: .shortened))
            }
            if let blocked = run.blocked {
                SettingsBanner(message: String(localized: "何も消していません。理由: \(RetentionReason.text(blocked))。ただし認証の監査記録は90日で消えます。"))
            }
            LabeledContent(String(localized: "消した件数"), value: "\(run.removed ?? 0)")
            LabeledContent(String(localized: "移した件数"), value: "\(run.moved ?? 0)")
            LabeledContent(String(localized: "失敗した件数"), value: "\(run.failed?.count ?? 0)")
        }
    }

    private func kindTitle(_ kind: String) -> String {
        switch kind {
        case "chat": String(localized: "会話の履歴")
        case "workdirs": String(localized: "作業フォルダ")
        case "transcripts": String(localized: "AIの実行記録")
        case "projects": String(localized: "ダウンロードしたライブラリと生成物")
        case "throughline": String(localized: "AIの作業記憶（Throughline）")
        default: String(localized: "工程表の履歴")
        }
    }

    private func card<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            BellSectionHeader(title)
            content()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16).bellCard()
    }

    private func note(_ text: String) -> some View {
        Text(text).font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).fixedSize(horizontal: false, vertical: true)
    }

    private func field(_ title: String, text: Binding<String>) -> some View {
        labelled(title) {
            TextField("", text: text)
                .textFieldStyle(.roundedBorder).textInputAutocapitalization(.never).autocorrectionDisabled()
                .accessibilityLabel(title)
        }
    }

    /// A placeholder disappears once a saved value fills the field, so the name stays above it.
    private func labelled(_ title: String, @ViewBuilder field: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).accessibilityHidden(true)
            field()
        }
    }

    /// Takes the saved values as the starting edit. The password field stays empty: the server never returns it.
    private func adopt() {
        guard let status = home.retention else { return }
        draft = status.policy
        choice = status.policy.map { $0.mode == "delete" ? "delete" : ($0.destination ?? "") } ?? ""
        if let nas = status.destinations["nas"], server.isEmpty {
            server = nas.server ?? ""
            port = nas.port.map(String.init) ?? ""
            share = nas.share ?? ""
            folder = nas.folder ?? ""
            user = nas.user ?? ""
        }
    }

    private func save() async {
        var policy = draft ?? RetentionPolicy()
        policy.mode = choice == "delete" ? "delete" : "move"
        policy.destination = choice == "delete" ? nil : choice
        await write("/api/retention/policy", method: "PUT") {
            struct Saved: Decodable { let policy: RetentionPolicy }
            let _: Saved = try await store.api.put("/api/retention/policy", body: policy)
            savedNotice = true
            return nil
        }
    }

    private func connect<Body: Encodable>(_ request: Body) async {
        await write("/api/retention/destination", method: "POST") {
            let refusal = try await store.api.setRetentionDestination(request)
            if refusal == nil { password = "" }
            return refusal
        }
    }

    /// One write at a time; afterwards the saved state is read again. The returned text is the server's refusal.
    private func write(_ path: String, method: String, _ operation: () async throws -> String?) async {
        writing.take("WRITE")
        defer { writing.take("FINISHED") }
        errorText = nil
        savedNotice = false
        do { errorText = try await operation() }
        catch is CancellationError { return }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error); return }
        catch {
            errorText = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: path, method: method, observation: .write)
        }
        await home.loadRetention()
    }
}
