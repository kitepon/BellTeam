import SwiftUI

/// Bot画像の選択・保存の状態。画面の根（`botProfileImageActions`）とHeroが同じ物を見る。
/// 操作シートをHeroの中に付けると、前面復帰や詳細シートの再配置で中身が作り直され、
/// 写真選択と切り抜きの途中状態が消える。シートは画面の根に付け、状態はここに置く。
@MainActor
final class BotProfileImageState: ObservableObject {
    @Published var imageAction: AvatarCropVariant?
    @Published var cropSource: AvatarCropSource?
    @Published var cropSettings: BotSettings?
    @Published var loadedLargeAvatar: String?
    @Published var largeAvatarError = false
    @Published fileprivate(set) var savingImage = false
    @Published fileprivate(set) var imageSaveErrors: [AvatarCropVariant: String] = [:]
    @Published fileprivate(set) var imageSaveMessage: String?
    @Published fileprivate(set) var pendingSelections = AvatarSelectionDrafts()
    /// 保存は済んだが、直後の名簿再取得が失敗して表示が追い付いていないvariant。
    private(set) var refreshFailedVariants: Set<AvatarCropVariant> = []

    static func usesSmallImage(_ bot: Bot) -> Bool {
        bot.avatarLargeVersion == nil || bot.avatarLargeVersion == bot.avatarVersion || bot.avatarLargeVersion == ""
    }

    static func avatarVersion(of bot: Bot?, variant: AvatarCropVariant) -> String? {
        variant == .small ? bot?.avatarVersion : bot?.avatarLargeVersion
    }

    /// 保存後の再取得が失敗しても、名簿が既に保存前と違う版なら表示は更新済みとして扱う。更新済みならtrue。
    func noteRefreshFailure(_ error: Error, variant: AvatarCropVariant, versionBeforeSave: String?,
                            current: Bot?, success: String) -> Bool {
        if Self.avatarVersion(of: current, variant: variant) != versionBeforeSave {
            imageSaveMessage = success
            return true
        }
        refreshFailedVariants.insert(variant)
        imageSaveErrors[variant] = String(localized: "画像を保存しましたが、表示を更新できませんでした。\n\(error.localizedDescription)")
        return false
    }

    /// 名簿の画像版が変わったら、後の更新で表示が追い付いたので古い再取得失敗を消す。
    func avatarVersionChanged(_ variant: AvatarCropVariant) {
        guard refreshFailedVariants.remove(variant) != nil else { return }
        imageSaveErrors[variant] = nil
        imageSaveMessage = String(localized: "画像を保存しました。")
    }

    func loadDrafts(for bot: Bot, store: AppStore) {
        pendingSelections = store.profileImageDrafts[bot.id] ?? AvatarSelectionDrafts()
    }

    func openImageActions(_ variant: AvatarCropVariant) {
        guard !savingImage else { return }
        cropSource = nil
        cropSettings = nil
        imageSaveMessage = nil
        imageAction = variant
    }

    private func persistImageSelections(for bot: Bot, store: AppStore) {
        if pendingSelections.isEmpty { store.profileImageDrafts.removeValue(forKey: bot.id) }
        else { store.profileImageDrafts[bot.id] = pendingSelections }
    }

    func discardImageSelection(_ variant: AvatarCropVariant, bot: Bot, store: AppStore) {
        guard !savingImage else { return }
        pendingSelections.discard(variant)
        persistImageSelections(for: bot, store: store)
        refreshFailedVariants.remove(variant)
        imageSaveErrors[variant] = nil
        imageSaveMessage = String(localized: "選択を破棄しました。")
    }

    func saveImage(_ selection: AvatarCropSelection, current: BotSettings,
                   variant: AvatarCropVariant, bot: Bot, store: AppStore) async {
        guard !savingImage else { return }
        pendingSelections.select(selection, for: variant)
        persistImageSelections(for: bot, store: store)
        refreshFailedVariants.remove(variant)
        imageSaveErrors[variant] = nil
        let versionBeforeSave = Self.avatarVersion(of: store.bots.first { $0.id == bot.id }, variant: variant)
        savingImage = true
        defer { savingImage = false }
        let path = "/api/bots/\(bot.id)"
        do {
            let result = try await store.api.saveBotAvatarSelection(id: bot.id, current: current,
                                                                     variant: variant, selection: selection)
            guard pendingSelections.finish(result, for: variant, matching: selection) else { return }
            persistImageSelections(for: bot, store: store)
            switch result {
            case .saved, .confirmed:
                imageSaveErrors[variant] = nil
                do {
                    try await store.refresh(origin: .avatarSave)
                    imageSaveMessage = String(localized: "画像を保存しました。")
                } catch {
                    _ = noteRefreshFailure(error, variant: variant, versionBeforeSave: versionBeforeSave,
                                           current: store.bots.first { $0.id == bot.id }, success: String(localized: "画像を保存しました。"))
                }
            case .different:
                imageSaveErrors[variant] = String(localized: "サーバーの画像は選んだ内容と一致しません。選択は保持しています。")
            case .unconfirmed(let error):
                imageSaveErrors[variant] = String(localized: "保存結果を確認できませんでした。選択は保持しています。\n\(error.localizedDescription)")
            }
        } catch let error where BellAPIError.isAuthenticationError(error) {
            guard pendingSelections.selection(for: variant) == selection else { return }
            imageSaveErrors[variant] = String(localized: "認証が必要です。選択は保持しています。")
            store.requireLogin(for: error)
        }
        catch {
            guard pendingSelections.finish(nil, for: variant, matching: selection) else { return }
            imageSaveErrors[variant] = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: path, method: "PATCH", observation: .write)
        }
    }

    func confirmImageSave(_ variant: AvatarCropVariant, bot: Bot, store: AppStore) async {
        guard !savingImage else { return }
        guard let selection = pendingSelections.selection(for: variant) else { return }
        refreshFailedVariants.remove(variant)
        let versionBeforeSave = Self.avatarVersion(of: store.bots.first { $0.id == bot.id }, variant: variant)
        savingImage = true
        defer { savingImage = false }
        do {
            let result = try await store.api.confirmBotAvatarSelection(id: bot.id,
                variant: variant, selection: selection)
            guard pendingSelections.finish(result, for: variant, matching: selection) else { return }
            persistImageSelections(for: bot, store: store)
            switch result {
            case .saved, .confirmed:
                imageSaveErrors[variant] = nil
                do { try await store.refresh(origin: .avatarConfirmation) }
                catch let error where BellAPIError.isAuthenticationError(error) { throw error }
                catch {
                    if noteRefreshFailure(error, variant: variant, versionBeforeSave: versionBeforeSave,
                                          current: store.bots.first { $0.id == bot.id },
                                          success: String(localized: "画像の保存を確認しました。")) { imageAction = nil }
                    return
                }
                imageSaveMessage = String(localized: "画像の保存を確認しました。")
                imageAction = nil
            case .different:
                imageSaveErrors[variant] = String(localized: "サーバーの画像は選んだ内容と一致しません。選択は保持しています。")
            case .unconfirmed(let error):
                imageSaveErrors[variant] = String(localized: "保存結果を確認できませんでした。選択は保持しています。\n\(error.localizedDescription)")
            }
        } catch let error where BellAPIError.isAuthenticationError(error) {
            guard pendingSelections.selection(for: variant) == selection else { return }
            imageSaveErrors[variant] = String(localized: "認証が必要です。選択は保持しています。")
            store.requireLogin(for: error)
        }
        catch {
            guard pendingSelections.selection(for: variant) == selection else { return }
            imageSaveErrors[variant] = String(localized: "保存結果を確認できませんでした。選択は保持しています。\n\(error.localizedDescription)")
        }
    }
}

extension View {
    /// Bot画像の操作シートを画面の根に付ける。`BotProfileHero`と同じ`images`を渡す。
    func botProfileImageActions(bot: Bot?, images: BotProfileImageState) -> some View {
        modifier(BotProfileImageActionsModifier(bot: bot, images: images))
    }
}

private struct BotProfileImageActionsModifier: ViewModifier {
    let bot: Bot?
    @ObservedObject var images: BotProfileImageState
    @EnvironmentObject private var store: AppStore

    func body(content: Content) -> some View {
        content.sheet(item: $images.imageAction) { variant in
            if let bot {
                BotProfileAvatarActions(bot: bot, variant: variant,
                    pendingSelection: images.pendingSelections.selection(for: variant),
                    previewRender: images.pendingSelections.previewRender(for: variant, small: bot.avatar,
                        large: images.loadedLargeAvatar, largeUsesSmall: BotProfileImageState.usesSmallImage(bot)),
                    isBusy: images.savingImage,
                    statusText: images.imageSaveErrors[variant],
                    onUse: { selection, current in
                        Task { await images.saveImage(selection, current: current, variant: variant, bot: bot, store: store) }
                    }, onConfirm: { Task { await images.confirmImageSave(variant, bot: bot, store: store) } },
                    onDiscard: { images.discardImageSelection(variant, bot: bot, store: store) },
                    settings: $images.cropSettings, cropSource: $images.cropSource)
                .environmentObject(store)
                .disabled(images.savingImage)
                .interactiveDismissDisabled(images.savingImage)
            }
        }
    }
}

struct BotProfileHero: View {
    let bot: Bot
    let smallSize: CGFloat
    @ObservedObject var images: BotProfileImageState
    @EnvironmentObject private var store: AppStore

    private var usesSmallImage: Bool { BotProfileImageState.usesSmallImage(bot) }
    private var backgroundImage: UIImage? {
        AvatarPortraitCache.image(for: usesSmallImage ? bot.avatar : images.loadedLargeAvatar ?? "")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            GeometryReader { area in
                // The small portrait sits at the bottom corner of the large one, like a badge, instead of covering its top.
                ZStack(alignment: .bottomLeading) {
                    Button { images.openImageActions(.large) } label: {
                        Group {
                            if let backgroundImage {
                                Image(uiImage: backgroundImage).resizable().scaledToFill()
                            } else {
                                LinearGradient(colors: [AvatarTone.accent(for: bot).opacity(0.75), AvatarTone.accent(for: bot)],
                                               startPoint: .topLeading, endPoint: .bottomTrailing)
                            }
                        }
                        .frame(width: area.size.width, height: area.size.height)
                        .clipped()
                    }
                    .buttonStyle(.plain)
                    .contentShape(Rectangle())
                    .accessibilityLabel("大画像の操作")
                    .accessibilityIdentifier("profile-large-avatar")
                    .disabled(images.savingImage)
                    Button { images.openImageActions(.small) } label: {
                        AvatarView(name: bot.name, avatar: bot.avatar,
                                   color: AvatarTone.accent(for: bot), size: smallSize)
                        .overlay(RoundedRectangle(cornerRadius: smallSize * 0.31)
                            .strokeBorder(.white, lineWidth: 3))
                        .shadow(color: .black.opacity(0.25), radius: 8, y: 3)
                    }
                    .buttonStyle(.plain)
                    .padding(14)
                    .zIndex(1)
                    .accessibilityLabel("小画像の操作")
                    .accessibilityIdentifier("profile-small-avatar")
                    .disabled(images.savingImage)
                }
                .frame(width: area.size.width, height: area.size.height)
                .clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous))
            }
            .aspectRatio(1, contentMode: .fit)
            if images.largeAvatarError {
                Text("大画像を読み込めませんでした。")
                    .font(.footnote).foregroundStyle(BellTheme.danger)
            }
            if images.savingImage { ProgressView("画像を保存しています…") }
            if let imageSaveMessage = images.imageSaveMessage { Text(imageSaveMessage).font(.footnote).foregroundStyle(BellTheme.mintText) }
            ForEach([AvatarCropVariant.small, .large], id: \.self) { variant in
                if let error = images.imageSaveErrors[variant] {
                    Text("\(variant == .small ? String(localized: "小画像") : String(localized: "大画像"))：\(error)")
                        .font(.footnote).foregroundStyle(BellTheme.danger)
                }
                if images.pendingSelections.selection(for: variant) != nil {
                    HStack {
                        Button("\(variant == .small ? String(localized: "小画像") : String(localized: "大画像"))の保存結果を確認") {
                            Task { await images.confirmImageSave(variant, bot: bot, store: store) }
                        }
                        Button("\(variant == .small ? String(localized: "小画像") : String(localized: "大画像"))の選択を破棄", role: .destructive) {
                            images.discardImageSelection(variant, bot: bot, store: store)
                        }
                    }
                    .disabled(images.savingImage)
                }
            }
            // displayName is name + position from the server; the hero shows them on two lines.
            Text(bot.name)
                .font(BellTheme.profileTitleFont.bold())
                .foregroundStyle(BellTheme.ink)
            if let jobTitle = bot.jobTitle {
                Text(jobTitle.name).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
            }
            if !bot.position.isEmpty {
                Text(bot.position).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
            }
            BellBadge(text: bot.online ? String(localized: "オンライン") : String(localized: "オフライン"), tone: bot.online ? .green : .gray, symbol: "circle.fill")
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .task(id: bot.id) { images.loadDrafts(for: bot, store: store) }
        .onChange(of: bot.avatarVersion) { images.avatarVersionChanged(.small) }
        .onChange(of: bot.avatarLargeVersion) { images.avatarVersionChanged(.large) }
        .task(id: "\(bot.id):\(bot.avatarLargeVersion ?? "")") {
            images.loadedLargeAvatar = nil
            images.largeAvatarError = false
            guard !usesSmallImage, let version = bot.avatarLargeVersion else { return }
            let path = "/api/bots/\(bot.id)/avatar-large"
            do {
                let image = try await store.api.avatar(path + "?v=" + version)
                try Task.checkCancellation()
                images.loadedLargeAvatar = image
            } catch is CancellationError { return }
            catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
            catch {
                images.largeAvatarError = true
                store.api.diagnostics.report(error, path: path, method: "GET", observation: .read(error, retainedData: false))
            }
        }
    }
}

private struct BotProfileAvatarActions: View {
    let bot: Bot
    let variant: AvatarCropVariant
    let pendingSelection: AvatarCropSelection?
    let previewRender: String
    let isBusy: Bool
    let statusText: String?
    let onUse: (AvatarCropSelection, BotSettings) -> Void
    let onConfirm: () -> Void
    let onDiscard: () -> Void
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @Binding var settings: BotSettings?
    @State private var loading = false
    @State private var lifetime = AvatarActionLifetime()
    @State private var adjustmentTask: Task<Void, Never>?
    @State private var unsupportedSchema = false
    @State private var errorText: String?
    @Binding var cropSource: AvatarCropSource?

    var body: some View {
        Group {
            if let cropSource, let settings {
                AvatarCropEditor(image: cropSource.image, variant: variant,
                                 initialCrop: cropSource.initialCrop,
                                 onDraftChange: { crop in
                    var draft = cropSource
                    draft.initialCrop = crop
                    self.cropSource = draft
                }) { selection in
                    onUse(selection, settings)
                }
            } else {
                NavigationStack {
                    VStack(spacing: 20) {
                        avatarPreview
                        Text(variant == .small ? "一覧や会話の横に出る小さな画像です。新しい画像を選ぶか、今の画像の切り抜きを調整します。"
                                               : "プロフィールの上に大きく出る画像です。新しい画像を選ぶか、今の画像の切り抜きを調整します。")
                            .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                            .multilineTextAlignment(.center)
                        AvatarImagePicker(onSelect: { image in
                            cropSource = AvatarCropSource(image: image, variant: variant)
                        }, onFailure: { errorText = String(localized: "画像を読み込めませんでした。") },
                        inactive: isBusy,
                        prepare: { await loadSettings() }) {
                            Text("画像変更").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bellPrimary)
                        .accessibilityIdentifier("profile-image-change")
                        .disabled(loading || unsupportedSchema || pendingSelection != nil)
                        Button {
                            let generation = lifetime.generation
                            adjustmentTask?.cancel()
                            adjustmentTask = Task {
                                guard await loadSettings(), !Task.isCancelled,
                                      lifetime.accepts(generation), let settings else { return }
                                adjust(settings)
                            }
                        } label: {
                            // Same width as 画像変更: the label fills, not the button frame.
                            Text("画像調整").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("profile-image-adjust")
                        .disabled(loading || unsupportedSchema)
                        if loading { ProgressView("画像情報を確認しています…") }
                        if let statusText { Text(statusText).font(.footnote).foregroundStyle(BellTheme.danger) }
                        if pendingSelection != nil {
                            Text("保存結果を確認できていない画像の選択を保持しています。")
                                .font(.footnote).foregroundStyle(BellTheme.muted)
                            Button("保存結果を確認", action: onConfirm)
                            Button("選択を破棄", role: .destructive, action: onDiscard)
                            Text("別の画像に変更するには、保持中の選択を破棄してください。")
                                .font(.footnote).foregroundStyle(BellTheme.muted)
                        }
                        if let settings, pendingSelection == nil && adjustmentImage(settings).source.isEmpty {
                            Text("元画像が残っていない場合、現在の切り抜きの外側は復元できません。")
                                .font(.footnote).foregroundStyle(BellTheme.muted)
                        }
                        if settings == nil && errorText != nil {
                            Button("画像情報を再読込") { Task { _ = await loadSettings() } }
                        }
                        if let errorText { Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger) }
                    }
                    .frame(maxWidth: 340)
                    .padding(24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                    .background(BellBackground())
                    .navigationTitle(variant == .small ? "小画像" : "大画像")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarLeading) {
                            Button("閉じる") {
                                cancelOperations()
                                dismiss()
                            }
                            .accessibilityIdentifier("profile-image-close")
                        }
                    }
                }
            }
        }
        .onAppear { lifetime.activate() }
        .onDisappear { cancelOperations() }
        .onChange(of: isBusy) { _, next in
            if next { cancelOperations() }
            else { lifetime.activate() }
        }
    }

    private func cancelOperations() {
        lifetime.invalidate()
        adjustmentTask?.cancel()
        loading = false
    }

    private var avatarPreview: some View {
        let image = cropSource?.image ?? AvatarPortraitCache.image(for: previewRender)
        let side: CGFloat = 220
        let corner = variant == .small ? side * 0.31 : 20
        return ZStack {
            RoundedRectangle(cornerRadius: corner, style: .continuous)
                .fill(LinearGradient(colors: [AvatarTone.accent(for: bot).opacity(0.75),
                                              AvatarTone.accent(for: bot)],
                                     startPoint: .topLeading, endPoint: .bottomTrailing))
            if let image {
                Image(uiImage: image).resizable().scaledToFill()
                    .frame(width: side, height: side).clipped()
            } else if !previewRender.isEmpty {
                Text(String(bot.name.prefix(1))).font(.system(size: 72, weight: .bold)).foregroundStyle(.white)
            }
        }
        .frame(width: side, height: side)
        .clipShape(RoundedRectangle(cornerRadius: corner, style: .continuous))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(image == nil ? "画像の表示待ち" : cropSource != nil ? "選択した画像" :
                            variant == .small ? "現在の小画像" : "現在の大画像")
        .accessibilityIdentifier("profile-image-preview-\(variant.rawValue)")
    }

    @discardableResult
    private func loadSettings() async -> Bool {
        let generation = lifetime.generation
        guard !isBusy, !Task.isCancelled, lifetime.accepts(generation) else { return false }
        if settings != nil { return true }
        guard !loading else { return false }
        loading = true
        defer { if lifetime.accepts(generation) { loading = false } }
        let path = "/api/bots/\(bot.id)"
        do {
            let response: BotProfileResponse = try await store.api.get(path)
            try Task.checkCancellation()
            guard !isBusy, lifetime.accepts(generation) else { return false }
            guard response.bot.avatarLarge != nil && response.bot.avatarSource != nil
                    && response.bot.avatarLargeSource != nil else {
                errorText = String(localized: "画像の独立編集はサーバー更新後に利用できます。")
                unsupportedSchema = true
                return false
            }
            settings = response.bot
            unsupportedSchema = false
            errorText = nil
            return true
        } catch is CancellationError { return false }
        catch let error where BellAPIError.isAuthenticationError(error) {
            guard !isBusy, !Task.isCancelled, lifetime.accepts(generation) else { return false }
            store.requireLogin(for: error)
            return false
        }
        catch {
            guard !isBusy, !Task.isCancelled, lifetime.accepts(generation) else { return false }
            errorText = String(localized: "画像情報を読み込めませんでした。\n\(error.localizedDescription)")
            store.api.diagnostics.report(error, path: path, method: "GET",
                                         observation: .read(error, retainedData: false))
            return false
        }
    }

    private func adjust(_ settings: BotSettings) {
        if let pendingSelection {
            guard let image = AvatarPortraitCache.image(for: pendingSelection.source) else {
                errorText = String(localized: "保持中の画像を読み込めませんでした。")
                return
            }
            cropSource = AvatarCropSource(image: image, variant: variant, initialCrop: pendingSelection.crop)
            return
        }
        let current = adjustmentImage(settings)
        guard let image = AvatarPortraitCache.image(for: current.source.isEmpty ? current.render : current.source) else {
            errorText = String(localized: "画像を読み込めませんでした。")
            return
        }
        cropSource = AvatarCropSource(image: image, variant: variant,
                                      initialCrop: current.source.isEmpty ? nil : current.crop)
    }

    private func adjustmentImage(_ settings: BotSettings) -> (render: String, source: String, crop: AvatarCropRect?) {
        if variant == .small {
            return (settings.avatar, settings.avatarSource ?? "", settings.avatarCrop)
        }
        if let large = settings.avatarLarge, !large.isEmpty {
            return (large, settings.avatarLargeSource ?? "", settings.avatarLargeCrop)
        }
        return (settings.avatar, settings.avatarSource ?? "", settings.avatarCrop)
    }
}

struct BotProfileAISection: View {
    let bot: Bot
    @EnvironmentObject private var store: AppStore

    /// Name, icon and color per AI; an unknown harness shows its own id with a generic icon.
    /// Original per-AI badges (no third-party logos): a color pair and an SF Symbol each.
    private var look: (name: String, symbol: String, tint: Color, end: Color) {
        func rgb(_ hex: UInt32) -> Color { Color(red: Double(hex >> 16 & 255) / 255, green: Double(hex >> 8 & 255) / 255, blue: Double(hex & 255) / 255) }
        switch bot.harness {
        case "claude": return ("Claude", "sun.max.fill", rgb(0xD97757), rgb(0xC25E3E))
        case "codex": return ("Codex", "chevron.left.forwardslash.chevron.right", rgb(0x10A37F), rgb(0x0D8A6B))
        case "gemini": return ("Gemini", "diamond.fill", rgb(0x3B82F6), rgb(0x2563EB))
        case "grok": return ("Grok", "bolt.fill", rgb(0x1F2937), rgb(0x111827))
        case "cursor": return ("Cursor", "cursorarrow.rays", rgb(0x0EA5E9), rgb(0x0284C7))
        case "antigravity": return ("Antigravity", "arrow.up.circle.fill", rgb(0x6147D4), rgb(0x4338CA))
        case "opencode": return ("OpenCode", "curlybraces", rgb(0x0F766E), rgb(0x115E59))
        case "gemini-web": return ("Gemini Web", "diamond.fill", rgb(0x3B82F6), rgb(0x2563EB))
        default: return (HarnessList.name(bot.harness, in: store.harnessList), "cpu", rgb(0x6147D4), rgb(0x6147D4))
        }
    }
    private var summary: String {
        switch (bot.model.isEmpty, bot.reasoningEffort.isEmpty) {
        case (true, true): String(localized: "モデルと思考の深さはCLIの既定で動きます")
        case (true, false): String(localized: "モデルはCLIの既定で動きます")
        case (false, true): String(localized: "思考の深さはCLIの既定で動きます")
        case (false, false): String(localized: "選んだモデルと思考の深さで動きます")
        }
    }
    let errorText: String?
    let onScreen: () -> Void
    /// Returns true when the restart succeeded. The server answers only after the new seat is up, so this can take a while.
    let onRestart: () async -> Bool
    /// The charts this member made (id, name). Only the iPad/Mac right panel passes them; the iPhone 詳細 shows none.
    var charts: [(id: String, name: String)] = []
    var openChart: (String) -> Void = { _ in }
    @State private var restarting = false
    @State private var confirmingRestart = false
    @State private var note: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text("AIと操作").font(BellTheme.secondaryFont.weight(.bold))
                .foregroundStyle(BellTheme.muted)
            HStack(spacing: 12) {
                SettingsIconTile(symbol: look.symbol, tint: look.tint, side: 40, end: look.end)
                VStack(alignment: .leading, spacing: 2) {
                    Text(look.name).font(.headline).foregroundStyle(BellTheme.ink)
                    Text(summary).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                    if let notice = bot.harnessNotice {
                        Text(notice).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.warning)
                    }
                }
            }
            .accessibilityElement(children: .combine)
            // The saved preferences as badges; the CLI's own default is said once in the summary, not as a badge.
            FlowBadges {
                if !bot.model.isEmpty { BellBadge(text: bot.model, tone: .violet, symbol: "cpu") }
                if !bot.reasoningEffort.isEmpty { BellBadge(text: String(localized: "思考の深さ \(EffortText.label(bot.reasoningEffort))"), tone: .gray, symbol: "gauge.with.dots.needle.67percent") }
                // 旧本体はaccountを返さない。その時は出さない。
                if let account = bot.account {
                    BellBadge(text: AccountText.slotName(account.slot), tone: .green, symbol: "person.crop.circle")
                        .accessibilityIdentifier("bot-account-slot")
                }
                if bot.fastMode { BellBadge(text: String(localized: "ファスト"), tone: .orange, symbol: "bolt.fill") }
            }
            MachineSeatStatusSection(bot: bot)
            Button(action: onScreen) {
                Label("Botの画面を見る", systemImage: "terminal").frame(maxWidth: .infinity)
            }
            .buttonStyle(.bellPrimary)
            ForEach(charts, id: \.id) { chart in
                Button { openChart(chart.id) } label: {
                    Label("工程表「\(chart.name)」を開く", systemImage: "square.stack.3d.up").frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("bot-lattice-chart-\(chart.id)")
            }
            Button(restarting ? "再起動しています…" : "会話セッションを再起動", systemImage: "arrow.counterclockwise") { confirmingRestart = true }
            .buttonStyle(.borderless)
            .disabled(restarting)
            .confirmationDialog("会話セッションを再起動しますか？", isPresented: $confirmingRestart, titleVisibility: .visible) {
                Button("再起動する", role: .destructive) {
                    Task {
                        restarting = true
                        note = nil
                        if await onRestart() { note = String(localized: "会話を再起動しました。") }
                        restarting = false
                    }
                }
                Button("やめる", role: .cancel) { }
            } message: { Text("実行中の作業は中断されることがあります。会話の記録は残ります。") }
            if let note { Label(note, systemImage: "checkmark.circle.fill").font(.footnote).foregroundStyle(BellTheme.success) }
            if let errorText { Label(errorText, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(BellTheme.danger) }
        }
        .font(BellTheme.secondaryFont)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .bellCard()
    }
}

struct BotProfileDetails: View {
    let bot: Bot
    @EnvironmentObject private var store: AppStore
    @State private var errorText: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if bot.profileLoaded {
                detail("担当する仕事", symbol: "briefcase.fill", tint: .blue, heading: BellTheme.headingBlue, value: bot.role)
                detail("性格・考え方", symbol: "brain.head.profile", tint: .pink, heading: BellTheme.headingPink, value: bot.personality)
                detail("口調", symbol: "text.bubble.fill", tint: .teal, heading: BellTheme.headingTeal, value: bot.speechStyle)
                detail("背景・見た目・関係性", symbol: "person.text.rectangle.fill", tint: .orange, heading: BellTheme.headingOrange, value: bot.profileText)
            } else if let errorText {
                Label(errorText, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(BellTheme.danger)
            } else {
                ProgressView()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // Read again on every open; held texts stay on screen meanwhile.
        .task(id: bot.id) {
            errorText = nil
            do { try await store.loadProfile(bot.id) }
            catch is CancellationError {}
            catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
            catch {
                guard !Task.isCancelled else { return }
                errorText = BellAPIError.operationFailureMessage(error)
                store.api.diagnostics.report(error, path: "/api/bots/\(bot.id)", method: "GET",
                                             observation: .read(error, retainedData: bot.profileLoaded))
            }
        }
    }

    /// One section as a card with its own icon; long text folds after a few lines (詳しく opens it).
    private func detail(_ title: LocalizedStringKey, symbol: String, tint: Color, heading: Color, value: String) -> some View {
        ProfileDetailCard(title: title, symbol: symbol, tint: tint, heading: heading, value: value)
    }
}

private struct ProfileDetailCard: View {
    let title: LocalizedStringKey
    let symbol: String
    let tint: Color
    let heading: Color
    let value: String
    @State private var expanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(title, systemImage: symbol)
                .font(BellTheme.secondaryFont.weight(.bold)).foregroundStyle(heading)
            if value.isEmpty {
                Text("未設定").font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
            } else if expanded || value.count <= 120 {
                SelectableText(value, font: BellTheme.profileBodyFont, color: BellTheme.ink)
            } else {
                Text(value).font(Font(BellTheme.profileBodyFont)).foregroundStyle(BellTheme.ink).lineLimit(4)
                Button("続きを読む") { withAnimation(.easeInOut(duration: 0.2)) { expanded = true } }
                    .font(BellTheme.secondaryFont.weight(.semibold))
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.06), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    }
}

/// Badges that wrap onto the next line instead of clipping.
private struct FlowBadges<Content: View>: View {
    @ViewBuilder var content: Content
    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) { content }
            VStack(alignment: .leading, spacing: 6) { content }
        }
    }
}

/// The one plain line for `Bot.seatLaunch` or `Bot.limitWait` (apple/members-and-rooms.md). Shared by the member rows and the conversation header.
struct SeatLaunchLine: View {
    let text: String
    let size: CGFloat
    var lines = 2
    var color = BellTheme.danger
    var identifier = "seat-launch-line"

    var body: some View {
        Text(text)
            .font(.system(size: size))
            .foregroundStyle(color)
            .lineLimit(lines)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier(identifier)
    }
}
