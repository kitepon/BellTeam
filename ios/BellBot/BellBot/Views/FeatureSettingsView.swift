import SwiftUI

/// Reusable row linking a relocated server feature to its editor (OnePasswordSettingEditor for 1Password, RoutingSettingsView for routing, FeatureSettingEditor otherwise).
struct RelocatedFeatureRow: View {
    let setting: FeatureSetting
    /// In a Form, iPhone's NavigationLink draws the disclosure arrow itself, so the row must not draw a second one.
    var inForm = false

    var body: some View {
        SettingsNavLink(title: setting.title, chevron: inForm) {
            if setting.id == "onePassword" {
                OnePasswordSettingEditor(setting: setting)
            } else if setting.id == "routing" {
                RoutingSettingsView(setting: setting)
            } else {
                FeatureSettingEditor(setting: setting)
            }
        } label: {
            FeatureRow(setting: setting, chevron: !inForm)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("feature-row-\(setting.id)")
    }
}

/// Card listing a specific slice of relocated server features, refreshing `/api/settings` on appear and surfacing read failures cleanly.
struct RelocatedFeatureCard: View {
    @EnvironmentObject private var store: AppStore
    let featureIDs: [String]?
    let emptyText: String?
    @State private var errorText: String?

    init(featureIDs: [String], emptyText: String? = nil) {
        self.featureIDs = featureIDs
        self.emptyText = emptyText
    }

    init(advancedOnly: Bool = true, emptyText: String? = nil) {
        self.featureIDs = nil
        self.emptyText = emptyText
    }

    private var shown: [FeatureSetting] {
        if let featureIDs {
            return featureIDs.compactMap { id in store.featureSettings.first { $0.id == id } }
        }
        return SettingsSummary.advancedFeatures(in: store.featureSettings)
    }

    var body: some View {
        Group {
            if !shown.isEmpty || errorText != nil || emptyText != nil {
                VStack(alignment: .leading, spacing: 4) {
                    if shown.isEmpty, errorText == nil, let emptyText {
                        Text(emptyText).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                    }
                    ForEach(shown) { setting in
                        RelocatedFeatureRow(setting: setting)
                        if setting.id != shown.last?.id { Divider().padding(.leading, 52) }
                    }
                    if let errorText {
                        SettingsBanner(message: String(localized: "機能の設定を読み込めませんでした。"), detail: errorText).padding(.top, 8)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(20).bellCard()
            } else {
                // An empty Group never runs .task, so nothing would load the settings this card waits for.
                Color.clear.frame(height: 0)
            }
        }
        .task {
            await AppStore.readUntilDone {
                do { try await store.refreshSettings(); errorText = nil; return true }
                catch is CancellationError { return true }
                catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error); return true }
                catch {
                    errorText = error.localizedDescription
                    store.api.diagnostics.report(error, path: "/api/settings", method: "GET", observation: .read(error, retainedData: !store.featureSettings.isEmpty))
                    return false
                }
            }
        }
    }
}

/// Form section hosting a single relocated server feature (e.g. routing, thinkingDisplay, cloudflare).
struct RelocatedFeatureFormSection: View {
    @EnvironmentObject private var store: AppStore
    let header: String
    let featureID: String
    @State private var errorText: String?

    private var setting: FeatureSetting? { store.featureSettings.first { $0.id == featureID } }

    var body: some View {
        Group {
            if let setting {
                Section(header: BellSectionHeader(header)) {
                    RelocatedFeatureRow(setting: setting, inForm: true)
                }
            } else if let errorText {
                Section(header: BellSectionHeader(header)) {
                    SettingsBanner(message: String(localized: "設定を読み込めませんでした。"), detail: errorText)
                }
            }
        }
        .task {
            guard setting == nil else { return }
            await AppStore.readUntilDone {
                do { try await store.refreshSettings(); errorText = nil; return true }
                catch is CancellationError { return true }
                catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error); return true }
                catch {
                    errorText = error.localizedDescription
                    store.api.diagnostics.report(error, path: "/api/settings", method: "GET", observation: .read(error, retainedData: !store.featureSettings.isEmpty))
                    return false
                }
            }
        }
    }
}

/// Icon, name, one plain line, a state badge and a chevron per feature.
private struct FeatureRow: View {
    let setting: FeatureSetting
    let chevron: Bool

    private var text: some View {
    VStack(alignment: .leading, spacing: 3) {
        Text(setting.title).font(.headline).foregroundStyle(BellTheme.ink).fixedSize(horizontal: false, vertical: true)
        if let failure = setting.error {
            // The code stays out of sight; the server's plain sentence is enough to act on.
            Text(failure.message).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.warning).lineLimit(2)
        } else if let summary = setting.look.summary {
            Text(summary).font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted).lineLimit(3).fixedSize(horizontal: false, vertical: true)
        }
    }
    }

    var body: some View {
        HStack(spacing: 14) {
            SettingsIconTile(symbol: setting.look.symbol, tint: setting.look.tint, side: 38)
            // A long badge beside a long title leaves a column a few letters wide: then the badge goes under the text.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 14) {
                    text.frame(minWidth: 160, idealWidth: 160, maxWidth: .infinity, alignment: .leading)
                    FeatureBadge(setting: setting)
                }
                VStack(alignment: .leading, spacing: 8) {
                    text.frame(maxWidth: .infinity, alignment: .leading)
                    FeatureBadge(setting: setting)
                }
            }
            if chevron {
                Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(BellTheme.muted)
                    .accessibilityHidden(true)
            }
        }
        .padding(.vertical, 10)
        .contentShape(Rectangle())
    }
}

struct FeatureBadge: View {
    let setting: FeatureSetting

    var body: some View {
        let state = setting.badge
        BellBadge(text: state.text, tone: state.tone, symbol: state.symbol)
            .accessibilityIdentifier("feature-badge-\(setting.id)")
    }
}

extension FeatureSetting {
    /// Client-side look per known feature; an unknown feature gets a generic icon and no summary.
    var look: (symbol: String, tint: Color, summary: String?) {
        switch id {
        case "routing": ("arrow.triangle.branch", .indigo, String(localized: "ルーム応答の振り分けと、忙しい時の分身への振り分け"))
        case "callBridge": ("phone.fill", .green, String(localized: "メンバーや他のチームのAIと通話でつなぎます"))
        case "cloudflare": ("lock.shield.fill", .orange, String(localized: "外からサーバーに接続する人をCloudflare Accessで確かめます"))
        case "diagnostics": ("stethoscope", .teal, String(localized: "鍵で守った窓口を開き、診断の集約先がアプリの不具合の記録を読み取れるようにします"))
        case "notifications": ("bell.badge.fill", .red, String(localized: "メンバーからの連絡をiPhoneとMacへ通知します"))
        case "openCodeCredit": ("creditcard.fill", .blue, nil)
        case "onePassword": ("key.fill", .blue, String(localized: "1Passwordの保管庫の鍵をメンバーが使えるようにします"))
        case "thinkingDisplay": ("brain", .purple, String(localized: "AIが考えている内容を、会話に表示します。"))
        default: ("puzzlepiece.extension.fill", .gray, nil)
        }
    }

    var badge: (text: String, symbol: String, tone: SettingsTone) {
        if id == "onePassword" {
            let state = OnePasswordState(self)
            let tone: SettingsTone = switch state { case .connected: .green; case .off: .gray; case .failed: .orange }
            return (state.badgeText, state.symbol, tone)
        }
        if error != nil { return (String(localized: "反映エラー"), "exclamationmark.triangle.fill", .orange) }
        return switch status {
        case "enabled": (String(localized: "有効"), "checkmark.circle.fill", .green)
        case "disabled": (String(localized: "オフ"), "pause.circle.fill", .gray)
        default: (String(localized: "未設定"), "circle.dashed", .gray)
        }
    }
}

/// The 通知の送信 (or any feature) editor in a sheet, for a button that must open it directly.
struct FeatureSettingSheet: View {
    let setting: FeatureSetting
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            FeatureSettingEditor(setting: setting, showsTitle: false)
                .toolbar { ToolbarItem(placement: .topBarLeading) { Button("閉じる") { dismiss() } } }
        }
        // A sheet closes by dismiss(), not by popping the settings pane behind it.
        .environment(\.settingsNavigator, nil)
    }
}

struct OnePasswordBadge: View {
    let state: OnePasswordState
    private var tone: SettingsTone { switch state { case .connected: .green; case .off: .gray; case .failed: .orange } }

    var body: some View {
        BellBadge(text: state.badgeText, tone: tone, symbol: state.symbol)
            .accessibilityIdentifier("onepassword-badge")
    }
}

/// 1Password連携: paste the service-account token once. The guide, badge and connection line come from the server's item.
struct OnePasswordSettingEditor: View {
    let setting: FeatureSetting
    @EnvironmentObject private var store: AppStore
    @Environment(\.openURL) private var openURL
    @State private var enabled = true
    @State private var token = ""
    @State private var guideOpen = true
    @State private var loading = true
    @State private var loaded = false
    @State private var errorText: String?
    @StateObject private var check = OnePasswordCheck()
    private var saving: Bool { check.saving }
    private var result: OnePasswordResult { check.result }

    private var current: FeatureSetting { store.featureSettings.first { $0.id == setting.id } ?? setting }
    private var state: OnePasswordState { OnePasswordState(current) }
    private var tokenField: FeatureField? { current.fields.first { $0.key == "token" && $0.secret } }
    private var resultTint: Color { switch result { case .connected: BellTheme.success; case .failed: BellTheme.danger; default: BellTheme.muted } }

    var body: some View {
        Form {
            if loaded {
                Section {
                    SettingsSubHeader(symbol: current.look.symbol, tint: current.look.tint, title: current.title, line: current.look.summary) {
                        OnePasswordBadge(state: state)
                    }
                }
                .listRowBackground(Color.clear)
                if let line = OnePasswordState.connectionLine(current) {
                    Section {
                        Text(line).font(.subheadline).foregroundStyle(BellTheme.muted).fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("onepassword-connection")
                    }
                } else if state == .off {
                    Section { Text("まだ連携していません。").font(.subheadline).foregroundStyle(BellTheme.muted) }
                }
                if let guide = current.guide {
                    Section {
                        DisclosureGroup(isExpanded: $guideOpen) {
                            VStack(alignment: .leading, spacing: 10) {
                                ForEach(Array(guide.steps.enumerated()), id: \.offset) { _, step in Text(step).font(.subheadline) }
                                if let link = guide.openableLink {
                                    Button(link.label, systemImage: "arrow.up.right.square") { openURL(link.url) }
                                        .accessibilityIdentifier("onepassword-guide-link")
                                }
                            }.padding(.vertical, 6)
                        } label: {
                            Text("作り方を見る").padding(.leading, 8)
                        }
                    }
                }
                Section(header: BellSectionHeader(String(localized: "サービスアカウントのトークン"))) {
                    // Inputs are locked while the PATCH is pending (an edit after 保存 is not in the sent request).
                    Toggle("1Passwordと連携する", isOn: $enabled).disabled(saving)
                    if let tokenField {
                        SecureField(tokenField.configured ? "登録済み・変更するときだけ入力" : "ops_で始まるトークンを貼る", text: $token, prompt: BellTheme.prompt(tokenField.configured ? "登録済み・変更するときだけ入力" : "ops_で始まるトークンを貼る"))
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                            .privacySensitive()
                            .disabled(saving)
                            .accessibilityLabel(tokenField.label)
                            .accessibilityIdentifier("onepassword-token")
                    }
                    Text("貼ったトークンは保存後、画面には表示されません。会話にも送られません。")
                        .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                }
                Section {
                    // The check's one result line (the failure reason is shown here only). An empty line takes no height.
                    if result != .none {
                        Text(result.text).font(.subheadline).foregroundStyle(resultTint)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("onepassword-result")
                            .listRowBackground(Color.clear)
                    }
                    SettingsMainButton(title: String(localized: "保存して連携を確かめる"), busyTitle: String(localized: "連携を確かめています…"), busy: saving, identifier: "onepassword-save") { Task { await save() } }
                        .disabled(loading)
                        .settingsButtonRow()
                    if let errorText {
                        Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger).accessibilityIdentifier("onepassword-save-error")
                            .listRowBackground(Color.clear)
                    }
                }
            }
            if loading { ProgressView() }
            if !loaded, let errorText {
                Section {
                    Text("設定を読み込めませんでした").font(.headline)
                    Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger)
                    Button("再読み込み") { Task { await load() } }.disabled(loading)
                }
            }
        }
        .navigationTitle(setting.title)
        .settingsSubPage()
        .task { await load() }
        // The guide opens while not connected and folds once connected; a reader's own toggle is kept between changes.
        .onChange(of: state == .connected) { _, connected in guideOpen = !connected }
        .onChange(of: store.featureSettings) { _, _ in check.refreshed(by: current) }
        .onDisappear { token = "" }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        do {
            try await store.refreshSettings()
            guard let item = store.featureSettings.first(where: { $0.id == setting.id }) else { throw BellAPIError.invalidResponse }
            enabled = item.enabled || item.status == "unconfigured"
            guideOpen = OnePasswordState(item) != .connected
            check.refreshed(by: item)
            loaded = true
            errorText = nil
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            errorText = error.localizedDescription
            store.api.diagnostics.report(error, path: "/api/settings", method: "GET", observation: .read(error, retainedData: !store.featureSettings.isEmpty))
        }
    }

    private func save() async {
        let pasted = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if enabled, !pasted.isEmpty || tokenField?.configured != true, let problem = OnePasswordState.tokenProblem(pasted) { errorText = problem; return }
        check.begin()
        defer { check.end() }
        token = ""
        errorText = nil
        do {
            let response = try await store.api.updateSetting(id: setting.id, body: FeatureSettingUpdate(enabled: enabled, values: pasted.isEmpty ? [:] : ["token": pasted]))
            check.saved(response.setting)
        } catch let error where BellAPIError.isAuthenticationError(error) {
            check.noAnswer()
            store.requireLogin(for: error); return
        } catch {
            check.noAnswer()
            errorText = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/settings/\(setting.id)", method: "PATCH", observation: .secretWrite)
            return
        }
        // The badge follows the reloaded item; the result line stays the PATCH response's.
        do { try await store.refreshSettings() }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { errorText = String(localized: "保存しました。表示を更新できませんでした（\(error.localizedDescription)）") }
    }
}

/// 振り分け専用 AI (`bellteam.routing-settings.v1`). Falls back to `FeatureSettingEditor` on HTTP 404 (older server).
struct RoutingSettingsView: View {
    let setting: FeatureSetting
    @EnvironmentObject private var store: AppStore
    @State private var record: RoutingSettings?
    @State private var legacyFallback = false
    @State private var loading = true
    @State private var saving = false
    @State private var errorText: String?
    @State private var savedText: String?

    @State private var typesafeDraft = ""
    @State private var typesafeClear = false
    @State private var geminiDraft = ""
    @State private var geminiClear = false
    @State private var priority = "typesafe"
    @State private var roomRouting = false
    @State private var cloneOffload = false

    private var current: FeatureSetting { store.featureSettings.first { $0.id == setting.id } ?? setting }
    private var draftProblem: String? {
        guard let record else { return nil }
        return RoutingSettings.draftProblem(
            typesafeConfigured: record.providers.typesafe.configured,
            typesafeDraft: typesafeDraft,
            typesafeClear: typesafeClear,
            geminiConfigured: record.providers.gemini.configured,
            geminiDraft: geminiDraft,
            geminiClear: geminiClear,
            roomRouting: roomRouting,
            cloneOffload: cloneOffload
        )
    }

    var body: some View {
        Group {
            if legacyFallback {
                FeatureSettingEditor(setting: current, showsTitle: false)
            } else {
                editorForm
            }
        }
        .navigationTitle(String(localized: "振り分け専用 AI"))
        .settingsSubPage()
        .task { await load(applyDraft: true) }
        .onDisappear { typesafeDraft = ""; geminiDraft = "" }
    }

    private var editorForm: some View {
        Form {
            if let record {
                Section {
                    let state = record.badge
                    SettingsSubHeader(symbol: current.look.symbol, tint: current.look.tint, title: String(localized: "振り分け専用 AI"), line: current.look.summary) {
                        BellBadge(text: state.text, tone: state.tone, symbol: state.symbol)
                            .accessibilityIdentifier("routing-badge")
                    }
                }
                .listRowBackground(Color.clear)

                if let error = record.error {
                    Section {
                        Text(error.message).font(.footnote).foregroundStyle(BellTheme.warning)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("routing-apply-error")
                    }
                }

                if record.runtime.showsFallbackNotice {
                    Section {
                        VStack(alignment: .leading, spacing: 6) {
                            Text(record.runtime.message ?? String(localized: "もう一方のAIへ切り替えて動作しています。"))
                                .font(.subheadline).foregroundStyle(BellTheme.muted)
                                .fixedSize(horizontal: false, vertical: true)
                            if let until = RoutingSettings.formatCooldown(record.runtime.cooldownUntil) {
                                Text("再試行予定：\(until)").font(.footnote).foregroundStyle(BellTheme.muted)
                            }
                        }
                        .accessibilityIdentifier("routing-runtime-notice")
                    }
                }

                Section(header: BellSectionHeader(String(localized: "使う機能"))) {
                    Toggle("ルーム応答の振り分け", isOn: $roomRouting)
                        .disabled(saving)
                        .accessibilityIdentifier("routing-toggle-room")
                    Toggle("忙しい時の分身への振り分け", isOn: $cloneOffload)
                        .disabled(saving)
                        .accessibilityIdentifier("routing-toggle-clone")
                }

                Section(header: BellSectionHeader(String(localized: "優先するAI")),
                        footer: Text("片方が上限や障害で使えない時は、もう片方へ自動で切り替わります。").font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)) {
                    Picker("優先するAI", selection: $priority) {
                        Text("TypeSafe").tag("typesafe")
                        Text("Google Gemini").tag("gemini")
                    }
                    .disabled(saving)
                    .accessibilityIdentifier("routing-priority")
                }

                Section(header: BellSectionHeader(String(localized: "APIキー")),
                        footer: Text("Google Gemini の有料版（Paid tier）API キー専用・無料枠不可・OpenCode 用キーとは別管理").font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)) {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("TypeSafe API キー").font(.subheadline.weight(.medium))
                        SecureField(
                            record.providers.typesafe.configured ? "登録済み・変更するときだけ入力" : "APIキーを入力",
                            text: $typesafeDraft,
                            prompt: BellTheme.prompt(record.providers.typesafe.configured ? "登録済み・変更するときだけ入力" : "APIキーを入力")
                        )
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .privacySensitive()
                        .disabled(saving || typesafeClear)
                        .accessibilityIdentifier("routing-typesafe-key")
                        if record.providers.typesafe.configured {
                            Toggle("TypeSafe API キーを削除", isOn: $typesafeClear)
                                .font(.footnote)
                                .disabled(saving || !typesafeDraft.isEmpty)
                                .accessibilityIdentifier("routing-typesafe-clear")
                        }
                    }
                    .padding(.vertical, 4)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Google Gemini 有料版 API キー").font(.subheadline.weight(.medium))
                        SecureField(
                            record.providers.gemini.configured ? "登録済み・変更するときだけ入力" : "APIキーを入力",
                            text: $geminiDraft,
                            prompt: BellTheme.prompt(record.providers.gemini.configured ? "登録済み・変更するときだけ入力" : "APIキーを入力")
                        )
                        .textInputAutocapitalization(.never).autocorrectionDisabled()
                        .privacySensitive()
                        .disabled(saving || geminiClear)
                        .accessibilityIdentifier("routing-gemini-key")
                        if record.providers.gemini.configured {
                            Toggle("Google Gemini 有料版 API キーを削除", isOn: $geminiClear)
                                .font(.footnote)
                                .disabled(saving || !geminiDraft.isEmpty)
                                .accessibilityIdentifier("routing-gemini-clear")
                        }
                    }
                    .padding(.vertical, 4)
                }

                Section {
                    SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"), busy: saving, identifier: "routing-save") {
                        Task { await save() }
                    }
                    .disabled(draftProblem != nil || loading)
                    .settingsButtonRow()
                    if let problem = draftProblem {
                        Label(problem, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(BellTheme.warning)
                            .accessibilityIdentifier("routing-draft-problem")
                    }
                    if let savedText {
                        Label(savedText, systemImage: "checkmark.circle.fill").font(.footnote).foregroundStyle(BellTheme.success)
                            .accessibilityIdentifier("routing-saved")
                    }
                    if let errorText {
                        Label(errorText, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(BellTheme.danger)
                            .accessibilityIdentifier("routing-error")
                        Button("再読み込み") { Task { await load(applyDraft: false) } }.disabled(loading)
                    }
                }
            }
            if loading && record == nil { ProgressView() }
            if !loading && record == nil, let errorText {
                Section {
                    Text("設定を読み込めませんでした").font(.headline)
                    Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger)
                    Button("再読み込み") { Task { await load(applyDraft: true) } }.disabled(loading)
                }
            }
        }
    }

    private func load(applyDraft: Bool) async {
        loading = true
        defer { loading = false }
        do {
            let loaded = try await store.api.routingSettings()
            record = loaded
            if applyDraft {
                priority = loaded.priority
                roomRouting = loaded.features.roomRouting
                cloneOffload = loaded.features.cloneOffload
                typesafeClear = false
                geminiClear = false
                typesafeDraft = ""
                geminiDraft = ""
            }
            errorText = nil
        } catch BellAPIError.httpStatus(404, _, _) {
            legacyFallback = true
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            errorText = error.localizedDescription
            store.api.diagnostics.report(error, path: RoutingSettings.path, method: "GET", observation: .read(error, retainedData: record != nil))
        }
    }

    private func save() async {
        guard let record, draftProblem == nil else { return }
        saving = true
        defer { saving = false }
        errorText = nil
        savedText = nil
        let tsTrimmed = typesafeDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let gmTrimmed = geminiDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let body = RoutingSettingsUpdate(
            revision: record.revision,
            typesafeApiKey: typesafeClear ? "" : (tsTrimmed.isEmpty ? nil : tsTrimmed),
            geminiApiKey: geminiClear ? "" : (gmTrimmed.isEmpty ? nil : gmTrimmed),
            priority: priority,
            features: .init(roomRouting: roomRouting, cloneOffload: cloneOffload)
        )
        // Clear secret text fields before awaiting so values do not linger in view state.
        typesafeDraft = ""
        geminiDraft = ""
        do {
            let response = try await store.api.updateRoutingSettings(body)
            self.record = response.routing
            priority = response.routing.priority
            roomRouting = response.routing.features.roomRouting
            cloneOffload = response.routing.features.cloneOffload
            typesafeClear = false
            geminiClear = false
            savedText = String(localized: "保存しました。")
            try? await store.refreshSettings()
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            errorText = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: RoutingSettings.path, method: "PATCH", observation: .secretWrite)
            // On 409 (another screen saved) or 500 (applied but unconfirmed), reload the server revision while preserving unsaved draft edits.
            if case .httpStatus(let status, _, _) = error as? BellAPIError, status == 409 || status >= 500 {
                if let latest = try? await store.api.routingSettings() {
                    self.record = latest
                }
            }
        }
    }
}

struct FeatureSettingEditor: View {
    let setting: FeatureSetting
    /// A sheet already shows the name in its own title bar.
    var showsTitle = true
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.settingsNavigator) private var navigator
    @State private var enabled = false
    @State private var values: [String: String] = [:]
    @State private var fields: [FeatureField] = []
    @State private var saving = false
    @State private var loading = true
    @State private var loaded = false
    @State private var errorText: String?
    /// Saved fields the owner chose to change; a saved value is never printed back.
    @State private var changing: Set<String> = []
    @State private var removing: FeatureField?

    private var currentSetting: FeatureSetting { store.featureSettings.first { $0.id == setting.id } ?? setting }

    /// Saved plain values (an address, a domain, an audience): shown only inside the closed 詳細.
    private var savedDetails: [FeatureField] { fields.filter { $0.configured && !$0.secret && !$0.value.isEmpty } }

    var body: some View {
        ScrollViewReader { proxy in
        Form {
            Section {
                SettingsSubHeader(symbol: currentSetting.look.symbol, tint: currentSetting.look.tint,
                                  title: showsTitle ? currentSetting.title : "", line: currentSetting.look.summary) { FeatureBadge(setting: currentSetting) }
            }
            .listRowBackground(Color.clear)
            if loaded {
                Section {
                    // Inputs are locked while the PATCH is pending, then the screen closes: later edits would be lost.
                    Toggle("有効にする", isOn: $enabled)
                } footer: { Group {
                    // A feature with no fields (thinkingDisplay) is the switch alone: nothing to register, so no guide.
                    if !fields.isEmpty { Text("必要な項目を登録してから有効にしてください。秘密の値は会話へ送られません。").font(BellTheme.secondaryFont) } }.foregroundStyle(BellTheme.muted)
                }
                .disabled(saving)
                if let failure = currentSetting.error {
                    // The code stays out of sight (closed 詳細 and diagnostics); the plain sentence is the action.
                    Section { Label(failure.message, systemImage: "exclamationmark.triangle.fill").foregroundStyle(BellTheme.warning) }
                }
                if let guide = currentSetting.guide {
                    Section {
                        ForEach(Array(guide.steps.enumerated()), id: \.offset) { _, step in Text(step).font(.subheadline) }
                        if let link = guide.openableLink {
                            Link(link.label, destination: link.url).accessibilityIdentifier("feature-guide-link")
                        }
                    }
                }
                if !fields.isEmpty {
                Section(header: BellSectionHeader(String(localized: "設定"))) {
                    ForEach(fields) { field in
                        if field.configured && !changing.contains(field.key) {
                            HStack(spacing: 10) {
                                Text(field.label)
                                Spacer(minLength: 8)
                                BellBadge(text: String(localized: "登録済み"), tone: .green, symbol: "checkmark.circle.fill")
                                Button("変更") { changing.insert(field.key) }
                                    .buttonStyle(.bordered).controlSize(.small)
                                    .accessibilityIdentifier("feature-change-\(field.key)")
                                if field.secret {
                                    Button("削除", role: .destructive) { removing = field }
                                        .buttonStyle(.bordered).controlSize(.small)
                                        .accessibilityIdentifier("feature-remove-\(field.key)")
                                }
                            }
                        } else {
                            VStack(alignment: .leading, spacing: 7) {
                                Text(field.label).font(.subheadline.weight(.semibold))
                                if field.secret {
                                    SecureField(field.label, text: value(for: field.key), prompt: BellTheme.prompt(field.configured ? "変更するときだけ入力" : "ここに貼り付け"))
                                        .textContentType(.password)
                                } else {
                                    TextField(field.label, text: value(for: field.key), prompt: BellTheme.prompt("入力してください"))
                                }
                            }
                            .textInputAutocapitalization(.never).autocorrectionDisabled()
                        }
                    }
                }
                .disabled(saving)
                }
                if !savedDetails.isEmpty || currentSetting.error != nil {
                    Section {
                        DisclosureGroup("詳細") {
                            ForEach(savedDetails) { field in
                                LabeledContent(field.label) { Text(field.value).textSelection(.enabled).multilineTextAlignment(.trailing) }
                            }
                            if let failure = currentSetting.error { LabeledContent("符号") { Text(failure.code).textSelection(.enabled) } }
                        }
                        .font(BellTheme.detailFont)
                    }
                }
            }
            // The one prominent button; its failure line sits right under it.
            Section {
                SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"), busy: saving, identifier: "feature-save") { Task { await save() } }
                    .disabled(loading || !loaded)
                    .settingsButtonRow()
                if let errorText {
                    if !loaded { Text("設定を読み込めませんでした").font(.headline) }
                    Label(errorText, systemImage: "exclamationmark.triangle.fill").font(.footnote).foregroundStyle(BellTheme.danger)
                    Button("再読み込み") { Task { await loadSettings() } }.disabled(loading).id("feature-failure-end")
                }
            }
            if loading && !loaded { HStack { Spacer(); ProgressView("読み込んでいます…"); Spacer() } }
        }
        .navigationTitle(setting.title)
        .settingsSubPage()
        .alert("保存した値を削除しますか？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }), presenting: removing) { field in
            Button("削除しない", role: .cancel) { }
            Button("削除", role: .destructive) { Task { await save(removing: field.key) } }
        } message: { field in Text("保存した「\(field.label)」を削除して、この機能をオフにします。") }
        .task { await loadSettings() }
        .onDisappear { clearSecrets() }
        // 保存 sits at the screen's edge, so the failure line under it would appear out of sight.
        .onChange(of: errorText) { _, text in if text != nil { withAnimation { proxy.scrollTo("feature-failure-end", anchor: .bottom) } } }
        }
    }

    private func value(for key: String) -> Binding<String> {
        Binding(get: { values[key, default: ""] }, set: { values[key] = $0 })
    }

    private func clearSecrets() { for field in fields where field.secret { values[field.key] = "" } }

    private func loadSettings() async {
        loading = true
        defer { loading = false }
        do {
            try await store.refreshSettings()
            guard let current = store.featureSettings.first(where: { $0.id == setting.id }) else { throw BellAPIError.invalidResponse }
            enabled = current.enabled
            fields = current.fields
            values = Dictionary(uniqueKeysWithValues: current.fields.map { ($0.key, $0.secret ? "" : $0.value) })
            loaded = true
            errorText = nil
        } catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            errorText = error.localizedDescription
            store.api.diagnostics.report(error, path: "/api/settings", method: "GET", observation: .read(error, retainedData: !store.featureSettings.isEmpty))
        }
    }

    /// `removing`: send only that secret as "" and turn the feature off (the server deletes it).
    private func save(removing key: String? = nil) async {
        saving = true
        defer { saving = false }
        let submitted = key.map { [$0: ""] } ?? Dictionary(uniqueKeysWithValues: fields.compactMap { field -> (String, String)? in
            let text = values[field.key, default: ""]
            return field.secret && text.isEmpty ? nil : (field.key, text)
        })
        clearSecrets()
        errorText = nil
        do {
            _ = try await store.api.updateSetting(id: setting.id, body: FeatureSettingUpdate(enabled: key == nil && enabled, values: submitted))
            let session: SessionResponse = try await store.api.get("/api/session")
            store.authMode = session.authMode
            try await store.refreshSettings()
            if key != nil { await loadSettings() } else if currentSetting.error == nil { if let navigator { navigator.pop() } else { dismiss() } }
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            errorText = BellAPIError.operationFailureMessage(error)
            store.api.diagnostics.report(error, path: "/api/settings", method: nil, observation: .secretWrite)
        }
    }
}
