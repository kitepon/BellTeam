import SwiftUI

struct ModelsResponse: Decodable { let models: [String: HarnessModels] }
struct HarnessModels: Decodable {
    let efforts: [String]
    let models: [ModelChoice]
    let error: ModelCatalogFailure?
    let defaultModel: String?
    let fastUnavailable: ModelCatalogFailure?

    func effortChoices(harness: String, model: String) -> [String] {
        if let listed = models.first(where: { $0.id == model }) { return listed.efforts }
        return harness == "cursor" && model.isEmpty ? [] : efforts
    }

    func fastModeUnavailableReason(model: String) -> String? {
        if let error { return error.message }
        if let fastUnavailable { return fastUnavailable.message }
        let selectedModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
        if selectedModel.isEmpty {
            guard let defaultModel, let choice = models.first(where: { $0.id == defaultModel }) else {
                return String(localized: "既定モデルの対応を確認できません。")
            }
            return choice.fast ? nil : String(localized: "このモデルはファストモードに対応していません。")
        }
        if let choice = models.first(where: { $0.id == selectedModel }), !choice.fast {
            return String(localized: "このモデルはファストモードに対応していません。")
        }
        // 一覧に無いIDはサーバーとAitermが可否を判定する。
        return nil
    }
}
struct ModelCatalogFailure: Decodable { let code: String; let message: String }
struct ModelChoice: Decodable, Identifiable {
    let id: String
    let efforts: [String]
    let fast: Bool
    /// サーバーの`display_name`（BellAPIのconvertFromSnakeCaseでdisplayNameに入る）。旧応答・cursorなどではnull／欠落。保存値と選択値は常にid。
    var displayName: String? = nil
    var label: String {
        let name = displayName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? id : name
    }
}

struct BotEditor: View {
    let initial: Bot?
    private let closeWindow: (() -> Void)?
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var catalog: [String: HarnessModels] = [:]
    /// a451: the server's install state per AI (AIの認証 list); empty from a server that does not return it.
    @State private var installs: [String: CLIInstall] = [:]
    @State private var loadingModels = true
    @State private var saving = false
    @State private var confirmingDeletion = false
    @State private var deletionResultUnconfirmed = false
    @State private var name = ""
    @State private var position = ""
    @State private var jobTitleId = ""
    @State private var jobTitleChoices: [JobTitle]?
    @StateObject private var jobTitleDefault = StateMachineRunner("job-title-default.machine.json")
    /// A member created by this save whose 役職 step then failed: a retry must not create it again.
    @State private var createdBotId: String?
    @State private var role = ""
    @State private var profileText = ""
    @State private var personality = ""
    @State private var speechStyle = ""
    /// false until the four texts are known: saving before that would write "" over them.
    @State private var textsLoaded = true

    static func textsReady(initial: Bot?, read: Bool) -> Bool { initial?.profileLoaded ?? true || read }
    @State private var harness = "codex"
    @State private var model = ""
    @State private var customModel = ""
    @State private var effort = ""
    @State private var fastMode = false
    @State private var configurationLocked = false
    @State private var color = "violet"
    @State private var avatar = ""
    @State private var avatarLarge: String?
    @State private var avatarSource: String?
    @State private var avatarCrop: AvatarCropRect?
    @State private var avatarLargeSource: String?
    @State private var avatarLargeCrop: AvatarCropRect?
    @State private var smallAvatarChanged = false
    @State private var largeAvatarChanged = false
    @State private var appearanceLoaded = false
    @State private var appearanceSchemaAvailable = false
    @State private var cropSource: AvatarCropSource?
    @State private var errorText: String?
    @State private var modelErrorText: String?
    @State private var saveResult: BotSaveResult?
    @State private var submittedSettings: BotSettings?
    @State private var terminalId = ""

    /// 「記憶と知識」「キャラクターシート」 pushed on this editor's own stack (existing members only).
    @State private var toolPath: [MemberToolScreen] = []

    init(initial: Bot?, closeWindow: (() -> Void)? = nil) {
        self.initial = initial
        self.closeWindow = closeWindow
        // プロフィールの保存はモデル候補の通信を待たない。最初の描画から保存済みの値を持つ。
        _name = State(initialValue: initial?.name ?? "")
        _position = State(initialValue: initial?.position ?? "")
        _jobTitleId = State(initialValue: initial?.jobTitleId ?? "")
        _role = State(initialValue: initial?.role ?? "")
        _profileText = State(initialValue: initial?.profileText ?? "")
        _personality = State(initialValue: initial?.personality ?? "")
        _speechStyle = State(initialValue: initial?.speechStyle ?? "")
        _textsLoaded = State(initialValue: Self.textsReady(initial: initial, read: false))
        _harness = State(initialValue: initial?.harness ?? "codex")
        _model = State(initialValue: initial?.model ?? "")
        _effort = State(initialValue: initial?.reasoningEffort ?? "")
        _fastMode = State(initialValue: initial?.fastMode ?? false)
        _configurationLocked = State(initialValue: initial?.configurationLocked ?? false)
        _color = State(initialValue: initial?.color ?? "violet")
        _avatar = State(initialValue: initial?.avatar ?? "")
        _appearanceLoaded = State(initialValue: initial == nil)
        _terminalId = State(initialValue: initial?.terminalId ?? "")
        #if DEBUG
        if initial != nil, let screen = MemberToolScreen.preview { _toolPath = State(initialValue: [screen]) }
        #endif
    }

    /// members C1 fields are sent only when this BellTeam has the terminals registry and the member DTO carries them.
    private var memberFieldsAvailable: Bool { initial.map { $0.terminalId != nil } ?? true }
    private var bindingAvailable: Bool { store.terminals.supported && memberFieldsAvailable }

    private var modelChoices: [ModelChoice] { catalog[harness]?.models ?? [] }
    private var effortChoices: [String] {
        catalog[harness]?.effortChoices(harness: harness, model: model) ?? []
    }
    private var fastModeUnavailableReason: String? {
        if loadingModels { return String(localized: "モデル候補を読み込んでいます。") }
        guard let selected = catalog[harness] else {
            return modelErrorText ?? String(localized: "モデル候補を読み込めませんでした。")
        }
        let selectedModel = model == "__custom__" ? customModel : model
        if model == "__custom__" && selectedModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return String(localized: "モデルIDを入力してください。")
        }
        return selected.fastModeUnavailableReason(model: selectedModel)
    }
    /// The bots SSE refresh replaces store.bots, so the configuration line follows the live record, not the Bot the editor opened with.
    private var liveBot: Bot? { initial.map { opened in store.bots.first { $0.id == opened.id } ?? opened } }
    private var deletionPending: Bool {
        initial.map { store.pendingBotDeletionIDs.contains($0.id) } ?? false
    }
    private var largeAvatarPreview: String {
        if let avatarLarge, !avatarLarge.isEmpty { return avatarLarge }
        return avatar
    }
    private var canEditVariantImages: Bool { appearanceLoaded && appearanceSchemaAvailable }

    var body: some View {
        NavigationStack(path: $toolPath) {
            Form {
                if let opened = liveBot {
                    // Whose editor this is, at a glance (the window toolbar title is not enough on Mac).
                    Section {
                        HStack(spacing: 14) {
                            AvatarView(name: opened.displayName, avatar: avatar.isEmpty ? opened.avatar : avatar,
                                       color: AvatarTone.accent(avatar: avatar.isEmpty ? opened.avatar : avatar, color: color), size: 64)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(name.isEmpty ? opened.displayName : name).font(.title2.bold()).foregroundStyle(BellTheme.ink)
                                if !position.isEmpty { Text(position).font(.subheadline).foregroundStyle(BellTheme.muted) }
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }
                Section(header: BellSectionHeader(String(localized: "メンバー"))) {
                    if initial == nil {
                        HStack {
                            Spacer()
                            AvatarImagePicker(onSelect: { cropSource = AvatarCropSource(image: $0, variant: .small) },
                                              onFailure: { errorText = String(localized: "画像を読み込めませんでした。") }) {
                                VStack(spacing: 8) {
                                    AvatarView(name: name.isEmpty ? "B" : name, avatar: avatar,
                                               color: AvatarTone.accent(avatar: avatar, color: color), size: 80)
                                    Text("小画像を変更").font(BellTheme.secondaryFont)
                                }
                            }
                            .disabled(!canEditVariantImages)
                            Spacer()
                        }
                    }
                    LabeledField(label: String(localized: "名前")) { TextField("名前", text: $name, prompt: BellTheme.prompt("呼び名")) }
                    LabeledField(label: String(localized: "担当")) { TextField("担当", text: $position, prompt: BellTheme.prompt("例：BellTeam Appleアプリ")) }
                    // Shown only when the master list was read; the choice is applied on 保存, never on selection.
                    if let choices = jobTitleChoices {
                        Picker("役職", selection: $jobTitleId) {
                            Text("なし").tag("")
                            ForEach(choices) { Text($0.name).tag($0.id) }
                        }
                        .accessibilityIdentifier("bot-job-title-picker")
                        .onChange(of: jobTitleId) { jobTitleDefault.take("CHANGED") }
                    }
                    Picker("テーマ色", selection: $color) {
                        Text("紫").tag("violet")
                        Text("ローズ").tag("rose")
                        Text("インディゴ").tag("indigo")
                    }
                }
                .disabled(deletionPending || deletionResultUnconfirmed)
                if initial == nil {
                    Section(header: BellSectionHeader(String(localized: "画像"))) {
                        if appearanceLoaded && !appearanceSchemaAvailable {
                            Text("画像の独立編集はサーバー更新後に利用できます。")
                                .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                        }
                        Button("小画像を再調整") { reopenCrop(.small) }
                            .disabled(avatar.isEmpty || !canEditVariantImages)
                        Button("小画像を削除", role: .destructive) {
                            avatar = ""; avatarSource = ""; avatarCrop = nil
                            smallAvatarChanged = true
                            persistDraft()
                        }
                        .disabled(avatar.isEmpty || !canEditVariantImages)
                        if !(avatarSource?.isEmpty == false), !avatar.isEmpty {
                            Text("元画像が残っていないため、現在の切り抜きの外側は再調整できません。")
                                .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                        }
                        AvatarImagePicker(onSelect: { cropSource = AvatarCropSource(image: $0, variant: .large) },
                                          onFailure: { errorText = String(localized: "画像を読み込めませんでした。") }) {
                            VStack(alignment: .leading, spacing: 8) {
                                if let image = AvatarPortraitCache.image(for: largeAvatarPreview) {
                                    Image(uiImage: image).resizable().scaledToFill()
                                        .frame(width: 160, height: 160).clipped()
                                        .clipShape(RoundedRectangle(cornerRadius: 14))
                                }
                                Text("大画像を変更")
                            }
                        }
                        .disabled(!canEditVariantImages)
                        Button("大画像を再調整") { reopenCrop(.large) }
                            .disabled(avatarLarge?.isEmpty != false || !canEditVariantImages)
                        if avatarLarge?.isEmpty == false {
                            if !(avatarLargeSource?.isEmpty == false) {
                                Text("大画像の元画像が残っていないため、現在の切り抜きの外側は再調整できません。")
                                    .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                            }
                            Button("大画像を削除（小画像と同じに戻す）", role: .destructive) {
                                avatarLarge = ""; avatarLargeSource = ""; avatarLargeCrop = nil
                                largeAvatarChanged = true
                                persistDraft()
                            }
                            .disabled(!canEditVariantImages)
                        }
                    }
                    .disabled(deletionPending || deletionResultUnconfirmed)
                }
                Section(header: BellSectionHeader("AI")) {
                    // Macのポップアップでは、候補が届く前に作った選択欄が保存済みのモデルを「CLIの既定」と表示した。
                    // 候補を読み終えてから選択欄を作る。
                    if loadingModels {
                        HStack(spacing: 10) {
                            ProgressView().controlSize(.small)
                            Text("使えるモデルを確かめています…").foregroundStyle(BellTheme.muted)
                        }
                    } else {
                        if let notice = liveBot?.harnessNotice, harness == initial?.harness {
                            Text(notice).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.warning)
                                .accessibilityIdentifier("harness-notice")
                        }
                        Picker("CLI", selection: Binding(get: { harness }, set: { next in
                            harness = next
                            model = ""
                            effort = ""
                        })) {
                            Text("Codex").tag("codex")
                            Text("Claude").tag("claude")
                            Text("Grok").tag("grok")
                            Text("Cursor").tag("cursor")
                            Text("Antigravity").tag("antigravity")
                            // Only a server that lists it in /api/models (a developer environment; contract gemini-web §6).
                            if catalog["gemini-web"] != nil { Text("Gemini Web").tag("gemini-web") }
                            // OpenCode likewise (contract opencode-seat.md); a member already on it keeps its name.
                            if catalog["opencode"] != nil || harness == "opencode" { Text("OpenCode").tag("opencode") }
                            // A retired AI the member still has: keep it selectable so the picker is valid until the user switches.
                            if !["codex", "claude", "grok", "cursor", "antigravity", "opencode"].contains(harness) && !(harness == "gemini-web" && catalog["gemini-web"] != nil) { Text("\(harness)（終了）").tag(harness) }
                        }
                        .accessibilityIdentifier("member-harness-picker")
                        if let install = installs[harness], install.isMissing {
                            Text(install.message).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.warning)
                                .fixedSize(horizontal: false, vertical: true)
                                .accessibilityIdentifier("harness-install-notice")
                            Text("設定の「AIの認証」で入れられます。").font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                        }
                        Picker("モデル", selection: Binding(get: { model }, set: { next in
                            model = next
                            if !effortChoices.contains(effort) { effort = "" }
                        })) {
                            Text("CLIの既定").tag("")
                            ForEach(modelChoices) { choice in Text(choice.label).tag(choice.id) }
                            Text("その他").tag("__custom__")
                        }
                        .disabled(catalog[harness]?.error != nil)
                        if model == "__custom__" {
                            TextField("モデルID", text: $customModel, prompt: BellTheme.prompt("モデルID")).textInputAutocapitalization(.never)
                        }
                        Picker("思考の深さ", selection: $effort) {
                            Text(EffortText.label("")).tag("")
                            ForEach(effortChoices, id: \.self) { Text(EffortText.label($0)).tag($0) }
                            if !effort.isEmpty && !effortChoices.contains(effort) {
                                Text("\(EffortText.label(effort))（現在の設定）").tag(effort)
                            }
                        }
                        .disabled(catalog[harness]?.error != nil)
                    }
                    Toggle("ファストモード", isOn: $fastMode)
                        .disabled(!fastMode && fastModeUnavailableReason != nil)
                        .accessibilityIdentifier("fast-mode-toggle")
                    Text("オンにすると利用枠を多く使います。")
                        .font(.footnote).foregroundStyle(BellTheme.muted)
                    // 読み込み中は上の進捗表示が状態を示す。赤字は読み込めない・選べない理由だけに使う。
                    if let reason = fastModeUnavailableReason, !loadingModels {
                        Text(reason).font(.footnote).foregroundStyle(BellTheme.danger)
                    }
                    if initial?.configurationLocked != nil {
                        Toggle("固定", isOn: $configurationLocked)
                            .accessibilityIdentifier("ai-configuration-lock-toggle")
                        Text("オンにすると、AIからのCLI・モデル・思考の深さの変更を断ります。ここでの変更はそのまま使えます。")
                            .font(.footnote).foregroundStyle(BellTheme.muted)
                    }
                    if let line = ConfigurationApplication.line(for: liveBot) {
                        let state = liveBot?.configurationApplication?.state
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            if let symbol = ConfigurationApplication.symbol(for: liveBot) {
                                Image(systemName: symbol).accessibilityHidden(true)
                            }
                            Text(line)
                        }
                        .font(.footnote)
                        .foregroundStyle(state == "failed" ? BellTheme.danger : state == "accepted" ? BellTheme.success : BellTheme.muted)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("member-configuration-status")
                    }
                }
                .disabled(deletionPending || deletionResultUnconfirmed)
                MemberTerminalSection(terminalId: $terminalId, memberFieldsAvailable: memberFieldsAvailable)
                    .disabled(deletionPending || deletionResultUnconfirmed)
                Section(header: BellSectionHeader(String(localized: "プロフィール"))) {
                    profileField(String(localized: "背景・見た目・関係性"), text: $profileText)
                    profileField(String(localized: "性格・考え方"), text: $personality)
                    profileField(String(localized: "口調"), text: $speechStyle)
                    profileField(String(localized: "担当する仕事"), text: $role)
                }
                .disabled(!textsLoaded || deletionPending || deletionResultUnconfirmed)
                if initial != nil {
                    MemberToolRows().disabled(deletionPending || deletionResultUnconfirmed)
                    Section {
                        if deletionPending || deletionResultUnconfirmed {
                            Text(deletionPending
                                 ? "削除を受け付けました。メンバーが一覧から消えるまで、削除完了は確認できません。"
                                 : "削除要求の結果を確認できませんでした。再操作する前に一覧を確認してください。")
                                .font(.footnote).foregroundStyle(BellTheme.muted)
                            Button("削除結果を確認") { Task { await confirmDeletion() } }
                                .accessibilityIdentifier("confirm-member-deletion")
                        } else {
                            Button(role: .destructive) { confirmingDeletion = true } label: {
                                Label("メンバーを削除", systemImage: "trash").frame(maxWidth: .infinity)
                            }
                            .buttonStyle(.bordered).tint(.red)
                            .accessibilityIdentifier("delete-member")
                        }
                    } footer: { Group {
                        Text("このメンバーの会話・予定・記憶を含むプロジェクトを削除し、ルームから外します。元に戻せません。") }.foregroundStyle(BellTheme.muted)
                    }
                }
                if let saveResult {
                    switch saveResult {
                    case .saved:
                        Text("メンバーの内容は保存しました。")
                            .font(.footnote).foregroundStyle(BellTheme.mintText)
                    case .confirmed:
                        Text("保存した内容をサーバーで確認しました。")
                            .font(.footnote).foregroundStyle(BellTheme.mintText)
                    case .different:
                        Text("サーバーの保存内容は入力と一致していません。入力は残しています。")
                            .font(.footnote).foregroundStyle(BellTheme.danger)
                        Button("保存結果を確認") { Task { await confirmSave() } }.disabled(saving)
                    case .unconfirmed(let error):
                        Text("保存結果を確認できませんでした。入力は残しています。\n\(error.localizedDescription)")
                            .font(.footnote).foregroundStyle(BellTheme.danger)
                        Button("保存結果を確認") { Task { await confirmSave() } }.disabled(saving)
                    }
                }
                if let errorText { Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger).accessibilityIdentifier("member-save-error") }
            }
            .disabled(saving)
            .scrollContentBackground(.hidden)
            .background(BellBackground())
            .navigationTitle(initial == nil ? "メンバーを追加" : "メンバーを編集")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: MemberToolScreen.self) { screen in
                if let initial { MemberToolDestination(screen: screen, bot: initial) }
            }
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button(hasSavedResult || deletionPending || deletionResultUnconfirmed ? "閉じる" : "キャンセル") { close() }.disabled(saving)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("保存") { Task { await save() } }.fontWeight(.semibold)
                        .disabled(saving || !textsLoaded || deletionPending || deletionResultUnconfirmed)
                        .accessibilityIdentifier("save-member")
                }
            }
            .task { await load() }
            .task { await store.refreshTerminals() }
            .task { await loadJobTitleChoices() }
            .onReceive(store.jobTitleChanges) { Task { await loadJobTitleChoices() } }
            .onChange(of: settings) { _, _ in
                persistDraft()
                saveResult = nil
                submittedSettings = nil
            }
            .sheet(item: $cropSource) { source in
                AvatarCropEditor(image: source.image, variant: source.variant, initialCrop: source.initialCrop) { selected in
                    switch source.variant {
                    case .small:
                        avatar = selected.render
                        avatarSource = selected.source
                        avatarCrop = selected.crop
                        smallAvatarChanged = true
                    case .large:
                        avatarLarge = selected.render
                        avatarLargeSource = selected.source
                        avatarLargeCrop = selected.crop
                        largeAvatarChanged = true
                    }
                    persistDraft()
                }
            }
            .alert("「\(initial?.displayName ?? "")」を削除しますか？", isPresented: $confirmingDeletion) {
                Button("削除", role: .destructive) { Task { await deleteMember() } }
                Button("キャンセル", role: .cancel) {}
            } message: {
                Text("AIセッションを停止し、このメンバーの設定・会話・予定・記憶を含むプロジェクトを削除します。ルームからも外れ、元に戻せません。")
            }
            .onChange(of: store.bots.map(\.id)) { _, ids in
                if let initial, !ids.contains(initial.id) { close() }
            }
        }
    }

    private func profileField(_ title: String, text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title).font(.caption.weight(.semibold)).foregroundStyle(BellTheme.muted)
            TextField(title, text: text, prompt: BellTheme.prompt(verbatim: title), axis: .vertical).lineLimit(3...7)
        }
    }

    private func load() async {
        if let initial {
            if let draft = store.botEditorDrafts[initial.id] {
                let saved = draft.settings
                name = saved.name; profileText = saved.profileText
                personality = saved.personality; speechStyle = saved.speechStyle
                position = saved.position; role = saved.role; avatar = saved.avatar
                color = saved.color; harness = saved.harness; model = saved.model
                effort = saved.reasoningEffort; fastMode = saved.fastMode
                configurationLocked = saved.configurationLocked ?? false
                avatarLarge = saved.avatarLarge; avatarSource = saved.avatarSource
                avatarCrop = saved.avatarCrop; avatarLargeSource = saved.avatarLargeSource
                avatarLargeCrop = saved.avatarLargeCrop
                if let id = saved.terminalId { terminalId = id }
                smallAvatarChanged = draft.smallAvatarChanged
                largeAvatarChanged = draft.largeAvatarChanged
                appearanceLoaded = draft.appearanceLoaded
                textsLoaded = true
            } else {
                await loadTexts(of: initial)
            }
        } else {
            appearanceSchemaAvailable = store.bots.contains { $0.avatarLargeVersion != nil }
        }
        do {
            let response: ModelsResponse = try await store.api.get("/api/models")
            guard !Task.isCancelled else { return }
            catalog = response.models
            modelErrorText = nil
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            guard !Task.isCancelled else { return }
            modelErrorText = error.localizedDescription
            store.api.diagnostics.report(error, path: "/api/models", method: "GET", observation: .read(error, retainedData: !catalog.isEmpty))
        }
        do {
            let list: HarnessAuthenticationsResponse = try await store.api.get("/api/harness-auth")
            installs = Dictionary(list.harnesses.compactMap { option in option.install.map { (option.id, $0) } }, uniquingKeysWith: { first, _ in first })
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            guard !Task.isCancelled else { return }
            store.api.diagnostics.report(error, path: "/api/harness-auth", method: "GET", observation: .read(error, retainedData: !installs.isEmpty))
        }
        // 候補を読めなかった時も、保存済みのモデルを「CLIの既定」に見せない。
        let configuredModel = model == "__custom__" ? customModel : model
        if !configuredModel.isEmpty,
           !modelChoices.contains(where: { $0.id == configuredModel }) {
            model = "__custom__"
            customModel = configuredModel
        }
        loadingModels = false
    }

    private func loadTexts(of initial: Bot) async {
        struct Response: Decodable { let bot: BotProfileTexts }
        let path = "/api/bots/\(initial.id)"
        do {
            let texts = try await (store.api.get(path + "?avatar=omit") as Response).bot
            // A field the user has already changed keeps their text.
            if role == initial.role { role = texts.role }
            if profileText == initial.profileText { profileText = texts.profileText }
            if personality == initial.personality { personality = texts.personality }
            if speechStyle == initial.speechStyle { speechStyle = texts.speechStyle }
            textsLoaded = Self.textsReady(initial: initial, read: true)
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            guard !Task.isCancelled else { return }
            if !textsLoaded { errorText = BellAPIError.operationFailureMessage(error) }
            store.api.diagnostics.report(error, path: path, method: "GET", observation: .read(error, retainedData: textsLoaded))
        }
    }

    private func reopenCrop(_ variant: AvatarCropVariant) {
        let render = variant == .small ? avatar : avatarLarge ?? ""
        let source = variant == .small ? avatarSource ?? "" : avatarLargeSource ?? ""
        let crop = variant == .small ? avatarCrop : avatarLargeCrop
        guard let image = AvatarPortraitCache.image(for: source.isEmpty ? render : source) else {
            errorText = String(localized: "画像を読み込めませんでした。")
            return
        }
        cropSource = AvatarCropSource(image: image, variant: variant,
                                      initialCrop: source.isEmpty ? nil : crop)
    }

    private func persistDraft() {
        guard let initial, textsLoaded else { return }
        store.botEditorDrafts[initial.id] = BotEditorDraft(settings: settings,
            smallAvatarChanged: smallAvatarChanged, largeAvatarChanged: largeAvatarChanged,
            appearanceLoaded: appearanceLoaded)
    }

    /// The 一般 title: the default a new member takes (fixed requirement 4); the 役職 step is skipped when the choice is still this.
    private var generalJobTitleId: String { jobTitleChoices?.generalId ?? "" }

    private func loadJobTitleChoices() async {
        guard let titles = try? await store.api.jobTitles().titles else { return }
        jobTitleChoices = titles
        if initial == nil, jobTitleDefault.isIn("open"), jobTitleId.isEmpty { jobTitleId = generalJobTitleId }
    }

    private func save() async {
        guard textsLoaded, !deletionPending && !deletionResultUnconfirmed else { return }
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            errorText = String(localized: "名前を入力してください。"); return
        }
        let terminalOS = store.terminals.terminal(terminalId)?.os ?? TerminalOS.macos.rawValue
        if bindingAvailable, let problem = MemberBinding.problem(terminalId: terminalId) {
            errorText = problem; return
        }
        saving = true
        defer { saving = false }
        errorText = nil
        saveResult = nil
        let request = settings
        submittedSettings = request
        do {
            if let initial {
                saveResult = try await store.api.saveBotSettings(id: initial.id, settings: request,
                                                                 originalFastMode: initial.fastMode,
                                                                 originalConfigurationLocked: initial.configurationLocked,
                                                                 smallAvatarChanged: smallAvatarChanged,
                                                                 largeAvatarChanged: largeAvatarChanged)
                guard case .saved? = saveResult else { return }
            } else {
                let body = BotSettingsRequest(settings: request, originalFastMode: false,
                                              smallAvatarChanged: smallAvatarChanged,
                                              largeAvatarChanged: largeAvatarChanged)
                if createdBotId == nil {
                    let created: CreatedBotResponse = try await store.api.post("/api/bots", body: body)
                    createdBotId = created.bot.id
                }
                saveResult = .saved
            }
            // Every server before the job-title release lacks the route; the picker is hidden there (choices nil), so nothing is sent.
            if let choices = jobTitleChoices, let botId = initial?.id ?? createdBotId, choices.needsAssignment(jobTitleId, current: initial?.jobTitleId) {
                try await store.api.assignJobTitle(botId: botId, jobTitleId: jobTitleId)
            }
            do { try await store.refresh(origin: .memberSave) } catch { /* 保存自体は完了済み */ }
            // The list keeps the texts held before this save.
            if let botId = initial?.id ?? createdBotId { try? await store.loadProfile(botId) }
            close()
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            if let code = TerminalErrorText.code(error), let text = TerminalErrorText.member(code, os: terminalOS) { errorText = text }
            else if case BellAPIError.httpStatus(_, let message?, _) = error { errorText = message }
            else { errorText = BellAPIError.operationFailureMessage(error) }
            store.api.diagnostics.report(error, path: "/api/bots", method: nil, observation: .write)
        }
    }

    private func deleteMember() async {
        guard let initial, !deletionPending && !deletionResultUnconfirmed else { return }
        saving = true
        defer { saving = false }
        errorText = nil
        saveResult = nil
        submittedSettings = nil
        do {
            try await store.requestBotDeletion(initial.id)
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            deletionResultUnconfirmed = BellAPIError.operationResultUnconfirmed(error)
            errorText = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/bots/\(initial.id)", method: "DELETE", observation: .write)
        }
    }

    private func confirmDeletion() async {
        guard let initial else { return }
        saving = true
        defer { saving = false }
        errorText = nil
        do {
            if try await store.confirmBotDeletion(initial.id) == false {
                errorText = String(localized: "メンバーはまだ一覧にあります。削除完了は確認できません。")
            }
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            errorText = String(localized: "削除結果を確認できませんでした。\n\(error.localizedDescription)")
            store.api.diagnostics.report(error, path: "/api/bots", method: "GET", observation: .read(error, retainedData: true))
        }
    }

    private var settings: BotSettings {
        BotSettings(name: name, profileText: profileText, personality: personality,
                    speechStyle: speechStyle, position: position, role: role, avatar: avatar,
                    color: color, harness: harness,
                    model: model == "__custom__" ? customModel : model, reasoningEffort: effort,
                    fastMode: fastMode,
                    configurationLocked: initial?.configurationLocked == nil ? nil : configurationLocked,
                    avatarLarge: avatarLarge, avatarSource: avatarSource,
                    avatarCrop: avatarCrop, avatarLargeSource: avatarLargeSource,
                    avatarLargeCrop: avatarLargeCrop,
                    terminalId: bindingAvailable ? terminalId : nil)
    }

    private var hasSavedResult: Bool {
        switch saveResult {
        case .saved?, .confirmed?: true
        default: false
        }
    }

    private func confirmSave() async {
        guard let initial, let submittedSettings else { return }
        saving = true
        defer { saving = false }
        do { saveResult = try await store.api.confirmBotSettings(id: initial.id, settings: submittedSettings,
            smallAvatarChanged: smallAvatarChanged, largeAvatarChanged: largeAvatarChanged) }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            errorText = error.localizedDescription
            store.api.diagnostics.report(error, path: "/api/bots", method: "GET", observation: .read(error, retainedData: true))
        }
    }

    private func close() {
        if let initial { store.botEditorDrafts.removeValue(forKey: initial.id) }
        if let closeWindow { closeWindow() }
        else { dismiss() }
    }
}

/// A field with its label always visible (a Form field otherwise shows only a fading placeholder).
struct LabeledField<Field: View>: View {
    let label: String
    @ViewBuilder var field: Field
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label).font(.subheadline.weight(.semibold)).foregroundStyle(BellTheme.muted)
            field
        }
        .padding(.vertical, 2)
    }
}

/// One member in the room editor: face, name, position, and add or remove.
private struct RoomMemberRow: View {
    let bot: Bot
    let selected: Bool
    let onToggle: () -> Void

    var body: some View {
        Button(action: onToggle) {
            HStack(spacing: 12) {
                AvatarView(name: bot.displayName, avatar: bot.avatar, color: AvatarTone.accent(for: bot), size: 34)
                VStack(alignment: .leading, spacing: 1) {
                    // displayName is name + position from the server; the row shows them on two lines.
                    Text(bot.name).foregroundStyle(BellTheme.ink)
                    if !bot.position.isEmpty {
                        Text(bot.position).font(.caption).foregroundStyle(BellTheme.muted).lineLimit(1)
                    }
                }
                Spacer(minLength: 8)
                Image(systemName: selected ? "minus.circle.fill" : "plus.circle.fill")
                    .font(.title3).foregroundStyle(selected ? BellTheme.danger : BellTheme.violet)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(selected ? "\(bot.displayName)を外す" : "\(bot.displayName)を加える")
        .accessibilityIdentifier("room-member-\(bot.id)")
    }
}

private struct RoomRequest: Encodable {
    let name: String
    let purpose: String
    let memberIds: [String]
    let defaultBotId: String?
    let avatar: String
}

struct RoomEditor: View {
    let initial: Room?
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var purpose = ""
    @State private var members: Set<String> = []
    @State private var defaultBot = ""
    @State private var avatar = ""
    @State private var cropSource: AvatarCropSource?
    @State private var saving = false
    @State private var confirmingDeletion = false
    @State private var errorText: String?
    @State private var memberQuery = ""
    @State private var showingAllMembers = false

    /// Not yet in the room, narrowed by the search text (name, display name, position).
    private var candidates: [Bot] {
        let query = memberQuery.trimmingCharacters(in: .whitespaces).lowercased()
        return store.bots.filter { bot in
            !members.contains(bot.id) && (query.isEmpty
                || [bot.displayName, bot.name, bot.position].contains { $0.lowercased().contains(query) })
        }
    }

    private func toggle(_ id: String) {
        if members.contains(id) {
            members.remove(id)
            if defaultBot == id { defaultBot = "" }
        } else {
            members.insert(id)
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section(header: BellSectionHeader(String(localized: "ルーム"))) {
                    HStack {
                        Spacer()
                        AvatarImagePicker(onSelect: { cropSource = AvatarCropSource(image: $0) },
                                          onFailure: { errorText = String(localized: "画像を読み込めませんでした。") }) {
                            VStack(spacing: 8) {
                                AvatarView(name: name.isEmpty ? "R" : name,
                                           avatar: avatar.isEmpty ? (store.bots.first { $0.id == defaultBot }?.avatar ?? "") : avatar,
                                           color: BellTheme.violet, size: 80, isRoom: true)
                                Text("写真を変更").font(.caption)
                            }
                        }
                        if !avatar.isEmpty {
                            Button("写真を削除", role: .destructive) { avatar = "" }.font(.caption)
                        }
                        Spacer()
                    }
                    LabeledField(label: String(localized: "ルーム名")) { TextField("ルーム名", text: $name, prompt: BellTheme.prompt("例：インフラ整備")) }
                    LabeledField(label: String(localized: "この部屋で共有する仕事")) {
                        TextField("この部屋で共有する仕事", text: $purpose, prompt: BellTheme.prompt("この部屋で話し合うこと・進める仕事"), axis: .vertical)
                            .lineLimit(3...7)
                    }
                }
                Section {
                    if members.isEmpty {
                        Label("まだ誰もいません。下から追加してください。", systemImage: "person.2.slash")
                            .foregroundStyle(BellTheme.muted)
                    }
                    ForEach(store.bots.filter { members.contains($0.id) }) { bot in
                        RoomMemberRow(bot: bot, selected: true) { toggle(bot.id) }
                    }
                } header: {
                    BellSectionHeader(String(localized: "参加メンバー（\(members.count)人）"))
                }
                Section {
                    HStack(spacing: 8) {
                        Image(systemName: "magnifyingglass").foregroundStyle(BellTheme.muted)
                        TextField("名前や役職で探す", text: $memberQuery, prompt: BellTheme.prompt("名前や役職で探す"))
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .accessibilityIdentifier("room-member-search")
                    }
                    if memberQuery.isEmpty && !showingAllMembers {
                        Button("すべてのメンバーから選ぶ（\(candidates.count)人）") { showingAllMembers = true }
                            .accessibilityIdentifier("room-member-show-all")
                    } else if candidates.isEmpty {
                        Text("見つかりません").foregroundStyle(BellTheme.muted)
                    } else {
                        ForEach(candidates) { bot in
                            RoomMemberRow(bot: bot, selected: false) { toggle(bot.id) }
                        }
                    }
                } header: {
                    BellSectionHeader(String(localized: "メンバーを追加"))
                }
                Section {
                    Picker("デフォルト送信先", selection: $defaultBot) {
                        Text("最初のメンバー").tag("")
                        ForEach(store.bots.filter { members.contains($0.id) }) { bot in
                            Text(bot.displayName).tag(bot.id)
                        }
                    }
                    .accessibilityIdentifier("room-default-bot")
                } header: {
                    BellSectionHeader(String(localized: "デフォルト送信先"))
                } footer: { Group {
                    // "最初のメンバー" is the first of the sorted ids that save() sends.
                    let recipient = defaultBot.isEmpty ? members.sorted().first : defaultBot
                    Text(Room.defaultRecipientNote(position: store.bots.first { $0.id == recipient }?.position)) }.foregroundStyle(BellTheme.muted)
                }
                if initial != nil {
                    Section {
                        Button(role: .destructive) { confirmingDeletion = true } label: {
                            Label("ルームを削除", systemImage: "trash").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered).tint(.red)
                        .accessibilityIdentifier("delete-room")
                    } footer: { Group {
                        Text("このルームの設定・会話履歴を削除します。参加メンバーは削除されません。") }.foregroundStyle(BellTheme.muted)
                    }
                }
            }
            .disabled(saving)
            .scrollContentBackground(.hidden)
            .background(BellBackground())
            .navigationTitle(initial == nil ? "ルームを作る" : "ルームを編集")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) { Button("キャンセル") { dismiss() }.disabled(saving) }
                ToolbarItem(placement: .topBarTrailing) {
                    HStack {
                        if saving { ProgressView().controlSize(.small) }
                        Button("保存") { Task { await save() } }.fontWeight(.semibold).disabled(saving)
                    }
                }
            }
            .onAppear(perform: populate)
            .sheet(item: $cropSource) { source in
                AvatarCropEditor(image: source.image) { avatar = $0 }
            }
            .alert("「\(initial?.name ?? "")」を削除しますか？", isPresented: $confirmingDeletion) {
                Button("削除", role: .destructive) { Task { await deleteRoom() } }
                Button("キャンセル", role: .cancel) {}
            } message: {
                Text("このルームの設定・会話履歴が削除され、元に戻せません。参加メンバーと個別の記憶は残ります。")
            }
            .alert("操作を完了できませんでした", isPresented: Binding(
                get: { errorText != nil }, set: { if !$0 { errorText = nil } }
            )) {
                Button("閉じる", role: .cancel) {}
            } message: {
                Text(errorText ?? "")
            }
        }
    }

    private func populate() {
        guard let initial else { return }
        name = initial.name
        purpose = initial.purpose
        members = Set(initial.memberIds)
        defaultBot = initial.defaultMemberId ?? ""
        avatar = initial.avatar
    }

    private func save() async {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            errorText = String(localized: "ルーム名を入力してください。"); return
        }
        saving = true
        defer { saving = false }
        let request = RoomRequest(name: name, purpose: purpose, memberIds: members.sorted(),
                                  defaultBotId: defaultBot.isEmpty ? nil : defaultBot, avatar: avatar)
        do {
            let response: RoomResponse
            if let initial {
                response = try await store.api.patch("/api/rooms/\(initial.id)", body: request)
            } else {
                response = try await store.api.post("/api/rooms", body: request)
            }
            store.applySavedRoom(response.room)
            dismiss()
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch BellAPIError.invalidResponse {
            errorText = String(localized: "保存結果を確認できませんでした。やり直す前にルーム一覧を確認してください。\nBellTeamからの応答を読み取れませんでした。")
            store.api.diagnostics.report(BellAPIError.invalidResponse, path: "/api/rooms", method: initial == nil ? "POST" : "PATCH", observation: .write)
        }
        catch let error as URLError {
            errorText = String(localized: "接続が切れ、保存結果を確認できませんでした。やり直す前にルーム一覧を確認してください。\n\(error.localizedDescription)")
            store.api.diagnostics.report(error, path: "/api/rooms", method: initial == nil ? "POST" : "PATCH", observation: .write)
        }
        catch {
            errorText = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/rooms", method: initial == nil ? "POST" : "PATCH", observation: .write)
        }
    }

    private func deleteRoom() async {
        guard let initial else { return }
        saving = true
        defer { saving = false }
        do {
            try await store.deleteRoom(initial.id)
            dismiss()
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            errorText = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/rooms", method: "DELETE", observation: .write)
        }
    }
}
