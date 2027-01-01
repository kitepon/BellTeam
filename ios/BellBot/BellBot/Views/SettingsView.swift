import SwiftUI

/// One titled section of the settings home (canonical 6-section structure + standalone bottom 全体停止).
struct SettingsSection: Identifiable, Hashable {
    let id: String
    let title: String?
    let pages: [SettingsPage]
}

/// One settings category: its own page, reached from the category list (iPhone) or the sidebar (iPad/Mac).
enum SettingsPage: String, CaseIterable, Identifiable, Hashable {
    case profile, rules, ratchet, jobTitles, ai, summary, terminals, notifications, display, connection, integrations, mcp, retention, update, advanced, billing, about, stop

    var id: String { rawValue }

    /// Canonical 6 sections in list order; 全体停止 stays alone at the bottom.
    static var sections: [SettingsSection] { [
        SettingsSection(id: "you-and-team", title: String(localized: "あなたとチーム"), pages: [.profile, .rules, .ratchet, .jobTitles]),
        SettingsSection(id: "ai-and-members", title: String(localized: "AIとメンバー"), pages: [.ai, .summary, .terminals]),
        SettingsSection(id: "notifications-and-display", title: String(localized: "通知と表示"), pages: [.notifications, .display]),
        SettingsSection(id: "connection-and-integrations", title: String(localized: "接続と外部連携"), pages: [.connection, .integrations, .mcp]),
        SettingsSection(id: "server-management", title: String(localized: "サーバー管理"), pages: [.retention, .update, .advanced]),
        SettingsSection(id: "account-and-handover", title: String(localized: "アカウントと端末引き継ぎ"), pages: [.billing, .about]),
        SettingsSection(id: "emergency-stop", title: nil, pages: [.stop]),
    ] }

    static var groups: [[SettingsPage]] { sections.map(\.pages) }

    var title: String {
        switch self {
        case .profile: String(localized: "プロフィール")
        case .rules: String(localized: "チームの決まり")
        case .ratchet: String(localized: "禁止ルール")
        case .jobTitles: String(localized: "役職")
        case .ai: String(localized: "AIの認証と切替")
        case .summary: String(localized: "チーム補助AI")
        case .terminals: String(localized: "端末")
        case .notifications: String(localized: "通知")
        case .display: String(localized: "settings.display.title", defaultValue: "表示")
        case .connection: String(localized: "接続")
        case .integrations: String(localized: "外部連携")
        case .mcp: String(localized: "MCP")
        case .retention: String(localized: "古いデータ")
        case .update: String(localized: "アップデート")
        case .advanced: String(localized: "詳細設定")
        case .billing: String(localized: "利用と課金・機種変更")
        case .about: String(localized: "このアプリについて")
        case .stop: String(localized: "全体停止")
        }
    }

    /// The old calm line: shown while the live state is not known yet, or when an older server does not return the item's data.
    var detail: String {
        switch self {
        case .profile: String(localized: "名前・写真・紹介文")
        case .rules: String(localized: "チームが守るあなたの決まり")
        case .ratchet: String(localized: "AIが実行・書き込みの前に守らされる禁止ルール")
        case .jobTitles: String(localized: "役職ごとのルールと、メンバーからの変更申請")
        case .ai: String(localized: "AIの認証と利用制限時の切り替え先")
        case .summary: String(localized: "仕事の要約を書くAIとルームの応答振り分け")
        case .terminals: String(localized: "メンバーの席を動かすMac・Windows・Linuxと、その鍵")
        case .notifications: String(localized: "メンバーからの連絡をこの端末に届ける")
        case .display: String(localized: "会話の開き方と思考の表示")
        case .connection: String(localized: "つないでいるサーバー・ログイン方法・外部アクセス")
        case .integrations: String(localized: "1Passwordや通話ブリッジなどの外部連携")
        case .mcp: String(localized: "使われているMCPと、個人用MCPの追加・削除")
        case .retention: String(localized: "期間を過ぎたデータを消すか、保存先へ移すか")
        case .update: String(localized: "サーバーの部品を最新にする")
        case .advanced: String(localized: "稼働中に数えない処理と不具合の記録の読み取り窓口")
        case .billing: String(localized: "購読の確認・購入・機種変更の引き継ぎ")
        case .about: String(localized: "アプリの版")
        case .stop: String(localized: "全員のAIの動作をまとめて止める")
        }
    }

    var symbol: String {
        switch self {
        case .profile: "person.crop.circle.fill"
        case .rules: "list.bullet.rectangle.fill"
        case .ratchet: "hand.raised.fill"
        case .jobTitles: "person.text.rectangle.fill"
        case .ai: "sparkles"
        case .summary: "text.badge.star"
        case .terminals: "desktopcomputer"
        case .notifications: "bell.badge.fill"
        case .display: "rectangle.stack.fill"
        case .connection: "network"
        case .integrations: "puzzlepiece.extension.fill"
        case .mcp: "point.3.connected.trianglepath.dotted"
        case .retention: "archivebox.fill"
        case .update: "arrow.down.circle.fill"
        case .advanced: "slider.horizontal.3"
        case .billing: "creditcard.fill"
        case .about: "info.circle.fill"
        case .stop: "stop.circle.fill"
        }
    }

    var tint: Color {
        switch self {
        case .profile: BellTheme.violet
        case .rules: .brown
        case .ratchet: .pink
        case .jobTitles: .orange
        case .ai: .purple
        case .summary: .pink
        case .terminals: .cyan
        case .notifications: .red
        case .display: .indigo
        case .connection: .blue
        case .integrations: .blue
        case .mcp: .indigo
        case .retention: .brown
        case .update: .teal
        case .advanced: .mint
        case .billing: .green
        case .about: .gray
        case .stop: .red
        }
    }

    var accessibilityID: String { self == .profile ? "settings-profile" : "settings-row-\(rawValue)" }

    static var versionText: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "-"
        let build = info?["CFBundleVersion"] as? String ?? "-"
        return String(localized: "\(short)（\(build)）")
    }

    #if DEBUG
    /// `-bellbot-preview-settings <page>` opens that page for screenshots.
    static var preview: SettingsPage? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-bellbot-preview-settings"), arguments.indices.contains(index + 1) else { return nil }
        return SettingsPage(rawValue: arguments[index + 1])
    }
    #else
    static var preview: SettingsPage? { nil }
    #endif
}

struct SettingsView: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    @EnvironmentObject private var store: AppStore
    @StateObject private var home = SettingsHomeState()
    @State private var narrow = false

    var body: some View {
        Group {
            if sizeClass == .regular && !narrow { SettingsSplitView() } else { SettingsPhoneView() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        // iPad portrait leaves the detail column too narrow for the 300pt category list plus a page; stack them there.
        // A pushed page reports width 0 for this covered container; keep the last real width then.
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { if $0 > 0 { narrow = $0 < 660 } }
        .environmentObject(home)
        .task {
            home.attach(store)
            await home.reload(full: true)
        }
        .onChange(of: store.eventRevision) { _, _ in Task { await home.reload(full: false) } }
        .onChange(of: scenePhase) { _, phase in if phase == .active { Task { await home.reload(full: true) } } }
    }
}

/// iPhone: the iOS Settings pattern — a category list, each row opening its own page.
private struct SettingsPhoneView: View {
    @EnvironmentObject private var home: SettingsHomeState
    @State private var path: [SettingsRoute] = SettingsPage.preview.map { [.page($0)] } ?? []

    var body: some View {
        NavigationStack(path: $path) {
            List {
                SettingsAttentionSection { route in
                    // An AI's login screen sits one step under the AI page, so back lands on the list of AIs.
                    if case .authentication = route { path = [.page(.ai), route] } else { path = [route] }
                }
                ForEach(SettingsPage.sections) { section in
                    Section {
                        ForEach(section.pages.filter(home.offers)) { page in
                            NavigationLink(value: SettingsRoute.page(page)) {
                                if page == .profile { SettingsProfileRow(large: true) }
                                else { SettingsCategoryRow(page: page) }
                            }
                            .accessibilityIdentifier(page.accessibilityID)
                        }
                    } header: {
                        if let title = section.title { BellSectionHeader(title) }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("設定")
            // Inside the iPad split view's detail column a pushed page does not inherit the object set around this stack.
            .navigationDestination(for: SettingsRoute.self) { SettingsRouteView(route: $0).environmentObject(home) }
        }
    }
}

/// iPad and Mac: category sidebar on the left, the chosen page on the right. Rows inside a page open in the right pane (SettingsDetailPane).
private struct SettingsSplitView: View {
    @EnvironmentObject private var home: SettingsHomeState
    @State private var selection: SettingsPage? = SettingsPage.preview ?? .profile
    @State private var pendingRoute: SettingsRoute?

    var body: some View {
        HStack(spacing: 0) {
            List(selection: $selection) {
                SettingsAttentionSection { route in
                    switch route {
                    case .page(let page): selection = page
                    case .authentication: selection = .ai
                    }
                    pendingRoute = route
                }
                ForEach(SettingsPage.sections) { section in
                    Section {
                        ForEach(section.pages.filter(home.offers)) { page in
                            Group {
                                if page == .profile { SettingsProfileRow(large: false, selected: selection == page) }
                                else { SettingsCategoryRow(page: page, selected: selection == page) }
                            }
                            .tag(page)
                            // Our own highlight: the system one turns gray when unfocused, where no one text colour passes 4.5:1 on both.
                            .listRowBackground(RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(selection == page ? BellTheme.violet : .clear))
                            .accessibilityIdentifier(page.accessibilityID)
                        }
                    } header: {
                        if let title = section.title { BellSectionHeader(title) }
                    }
                }
            }
            .listStyle(.sidebar)
            .frame(width: 300)
            #if targetEnvironment(macCatalyst)
            // Rows stop at the header instead of showing through it (audit F6).
            .clipped()
            #endif
            Divider()
            Group {
                if let selection {
                    SettingsDetailPane(page: selection, pendingRoute: $pendingRoute).id(selection)
                } else {
                    ContentUnavailableView("項目を選んでください", systemImage: "gearshape")
                }
            }
            .frame(maxWidth: .infinity)
        }
        .background(Color(.systemGroupedBackground))
    }
}

struct SettingsRouteView: View {
    let route: SettingsRoute

    var body: some View {
        switch route {
        case .page(let page): SettingsPageView(page: page)
        case .authentication(let harness, let slot): HarnessAuthenticationDestination(harnessID: harness, slot: slot)
        }
    }
}

struct SettingsIconTile: View {
    let symbol: String
    let tint: Color
    var side: CGFloat = 30
    /// When set, the tile fades from `tint` (top) to this color (bottom) instead of the system gradient.
    var end: Color? = nil

    var body: some View {
        RoundedRectangle(cornerRadius: side * 0.24, style: .continuous)
            .fill(end.map { AnyShapeStyle(LinearGradient(colors: [tint, $0], startPoint: .top, endPoint: .bottom)) } ?? BellTheme.iconTile(tint))
            .frame(width: side, height: side)
            .overlay(Image(systemName: symbol).font(.system(size: side * 0.52, weight: .semibold)).foregroundStyle(.white))
            .accessibilityHidden(true)
    }
}

private struct SettingsProfileRow: View {
    @EnvironmentObject private var store: AppStore
    let large: Bool
    var selected = false

    var body: some View {
        HStack(spacing: 14) {
            AvatarView(name: store.owner?.name ?? String(localized: "あなた"), avatar: store.owner?.avatar ?? "",
                       color: BellTheme.violet, size: large ? 60 : 36)
            VStack(alignment: .leading, spacing: 2) {
                Text(store.owner?.name ?? String(localized: "あなた")).font(large ? .title3.weight(.semibold) : .system(size: 15, weight: .semibold)).foregroundStyle(selected ? .white : .primary)
                Text("プロフィール").font(large ? .subheadline : .system(size: 12)).foregroundStyle(selected ? .white : BellTheme.muted)
            }
        }
        .padding(.vertical, large ? 6 : 2)
    }
}

/// A home row: icon, title, the item's live one-line state and its badge.
private struct SettingsCategoryRow: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var home: SettingsHomeState
    @AppStorage(ConversationOpening.storageKey) private var opening = ConversationOpening.rise
    let page: SettingsPage
    var selected = false

    #if targetEnvironment(macCatalyst)
    // Mac: normal Mac reading sizes, not the compact iOS-scaled ones.
    private let titleFont = Font.system(size: 14, weight: .medium)
    private let detailFont = Font.system(size: 12)
    private let detailLines = 1
    #else
    private let titleFont = Font.body
    private let detailFont = Font.footnote
    private let detailLines = 2
    #endif

    private var status: SettingsStatus {
        if let live = home.status(for: page, store: store) { return live }
        if page == .display { return SettingsStatus(line: opening == .fade ? String(localized: "フェードインだけ") : String(localized: "下から順に浮き上がる")) }
        return SettingsStatus(line: page.detail)
    }

    var body: some View {
        let status = status
        HStack(spacing: 12) {
            SettingsIconTile(symbol: page.symbol, tint: page.tint)
            SettingsRowText {
                Text(page.title).font(titleFont).foregroundStyle(selected ? .white : page == .stop ? BellTheme.danger : .primary)
            } detail: {
                // Mac's narrow column keeps one line (rows of equal height; the page head says it in full); iPhone and iPad wrap to two.
                Text(status.line).font(detailFont).foregroundStyle(selected ? .white : BellTheme.muted)
                    // A blocked old-data run ends with the audit-record warning: never cut it.
                    .lineLimit(page == .retention && status.needsAttention ? nil : detailLines).truncationMode(.tail)
                    .accessibilityIdentifier("settings-state-\(page.rawValue)")
            } badge: {
                if let badge = status.badge { BellBadge(text: badge, tone: status.tone, onSelection: selected) }
            }
            .stacked(page == .retention && status.needsAttention)
        }
        .padding(.vertical, 3)
    }
}

/// The name and state of a settings row. The badge sits beside them when the whole name fits on one line with it,
/// and under them otherwise, so a narrow column never cuts or splits the name (F22).
private struct SettingsRowText<Title: View, Detail: View, Badge: View>: View {
    @ViewBuilder let title: Title
    @ViewBuilder let detail: Detail
    @ViewBuilder let badge: Badge
    /// A long state line gets the whole row: the badge goes under it instead of squeezing it.
    var stacked = false

    func stacked(_ value: Bool) -> Self {
        var copy = self
        copy.stacked = value
        return copy
    }

    var body: some View {
        if stacked {
            under
        } else {
            ViewThatFits(in: .horizontal) {
                beside
                under
            }
        }
    }

    private var beside: some View {
            HStack(spacing: 6) {
                VStack(alignment: .leading, spacing: 2) {
                    title.lineLimit(1).fixedSize()
                    // Ideal width 0: only the name and badge decide whether this shape fits.
                    detail.frame(idealWidth: 0, maxWidth: .infinity, alignment: .leading)
                }
                badge
            }
    }

    private var under: some View {
            VStack(alignment: .leading, spacing: 2) {
                title.lineLimit(2).fixedSize(horizontal: false, vertical: true)
                detail
                badge
            }
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// 要対応: the items that need the user, above everything else. A tap goes to that item (an AI's own login screen for AIの認証).
private struct SettingsAttentionSection: View {
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var home: SettingsHomeState
    let open: (SettingsRoute) -> Void

    var body: some View {
        let items = home.attention(store: store)
        if !items.isEmpty {
            Section(header: BellSectionHeader(String(localized: "要対応"))) {
                ForEach(items) { item in
                    Button { open(item.route) } label: {
                        HStack(spacing: 12) {
                            SettingsIconTile(symbol: item.page.symbol, tint: item.page.tint)
                            SettingsRowText {
                                Text(item.page.title).foregroundStyle(.primary)
                            } detail: {
                                Text(item.status.line).font(.footnote).foregroundStyle(BellTheme.muted).lineLimit(item.page == .retention ? nil : ProcessInfo.processInfo.isMacCatalystApp ? 1 : 2).truncationMode(.tail)
                            } badge: {
                                if let badge = item.status.badge { BellBadge(text: badge, tone: item.status.tone) }
                            }
                            .stacked(item.page == .retention)
                        }
                        .padding(.vertical, 3)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    // The item's id is its page, so the sidebar list would highlight this shortcut as the selected row.
                    .selectionDisabled()
                    .accessibilityIdentifier("settings-attention-\(item.page.rawValue)")
                }
            }
        }
    }
}

/// Top of every page: the item's badge and live state sentence, then its one main button (`actions`). On iPad and Mac the page title leads,
/// because the window toolbar title is easy to miss.
struct SettingsPageHeader<Actions: View>: View {
    let page: SettingsPage
    @ViewBuilder var actions: Actions
    @EnvironmentObject private var store: AppStore
    @EnvironmentObject private var home: SettingsHomeState
    @Environment(\.settingsNavigator) private var navigator

    var body: some View {
        let status = home.status(for: page, store: store) ?? SettingsStatus(line: page.detail)
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 12) {
                SettingsIconTile(symbol: page.symbol, tint: page.tint, side: 36)
                if navigator != nil { Text(page.title).font(.title2.bold()) }
                Spacer(minLength: 8)
                if let badge = status.badge { BellBadge(text: badge, tone: status.tone) }
            }
            Text(status.line).font(BellTheme.detailFont).foregroundStyle(BellTheme.muted)
                .accessibilityIdentifier("settings-page-state")
            actions
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 4)
    }
}

extension SettingsPageHeader where Actions == EmptyView {
    init(page: SettingsPage) { self.init(page: page, actions: { EmptyView() }) }
}

/// A failure in plain words; the raw text only under 詳細.
struct SettingsBanner: View {
    let message: String
    var detail: String?
    @State private var showingDetail = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(message, systemImage: "exclamationmark.triangle.fill")
                .font(BellTheme.detailFont)
                .foregroundStyle(BellTheme.danger)
            if let detail {
                DisclosureGroup("詳細", isExpanded: $showingDetail) {
                    Text(detail).font(.caption).foregroundStyle(BellTheme.muted).textSelection(.enabled)
                }
                .font(.caption)
            }
        }
    }
}

/// The ONE prominent button of a settings page or sub-page: filled, violet, full width. While `busy` it says `busyTitle` and cannot be pressed.
/// Every other action on the page is quiet (bordered or plain); a destructive one is `role: .destructive` and asks first.
struct SettingsMainButton: View {
    let title: String
    var busyTitle: String? = nil
    var busy = false
    var identifier: String
    let action: () -> Void

    var body: some View {
        Button(action: action) { Text(busy ? (busyTitle ?? title) : title).frame(maxWidth: .infinity) }
            .buttonStyle(.bellPrimary)
            .disabled(busy)
            .accessibilityIdentifier(identifier)
    }
}

/// Header of every settings sub-page that is not a list item of its own (a feature, a terminal, an AI login): icon, title, one line, state.
struct SettingsSubHeader<Trailing: View>: View {
    let symbol: String
    let tint: Color
    let title: String
    var line: String?
    @ViewBuilder var trailing: Trailing

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            SettingsIconTile(symbol: symbol, tint: tint, side: 44)
            VStack(alignment: .leading, spacing: 4) {
                if !title.isEmpty { Text(title).font(.title3.bold()).fixedSize(horizontal: false, vertical: true) }
                if let line {
                    Text(line).font(BellTheme.detailFont).foregroundStyle(BellTheme.muted).fixedSize(horizontal: false, vertical: true)
                }
            }
            Spacer(minLength: 8)
            trailing
        }
        .padding(.vertical, 4)
    }
}

extension SettingsSubHeader where Trailing == EmptyView {
    init(symbol: String, tint: Color, title: String, line: String? = nil) {
        self.init(symbol: symbol, tint: tint, title: title, line: line, trailing: { EmptyView() })
    }
}

extension View {
    /// The one frame of a settings sub-page: content from the top, at most ~620 pt wide (like the update page), calm section spacing.
    func settingsSubPage() -> some View {
        self
            .listSectionSpacing(.custom(20))
            .scrollContentBackground(.hidden)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity, alignment: .top)
            .background(BellBackground())
    }

    /// A button row that sits on the page background instead of in a white section card (the prominent button of a Form).
    func settingsButtonRow() -> some View {
        self.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
    }
}

struct SettingsPageView: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.settingsNavigator) private var navigator
    let page: SettingsPage

    var body: some View {
        Group {
            switch page {
            case .profile: ProfileEditor()
            case .rules: UserRulesPage()
            case .ratchet: RatchetRulesPage()
            case .jobTitles: JobTitlesPage()
            case .ai: AISettingsPage().id(store.serverURL)
            case .summary: BackgroundAgentEditor()
            case .terminals: TerminalListPage()
            case .notifications: NotificationSettingsPage()
            case .display: DisplaySettingsPage()
            case .connection: ConnectionSettingsPage()
            case .integrations: IntegrationsSettingsPage()
            case .mcp: McpInventoryPage()
            case .retention: DataRetentionPage()
            case .update:
                ScrollView {
                    if navigator != nil { Text(page.title).font(.title2.bold()).frame(maxWidth: 620, alignment: .leading).padding(.horizontal, 18).padding(.top, 18) }
                    UpdateContent(updates: store.updates)
                }.background(BellTheme.canvas)
            case .advanced: AdvancedSettingsPage()
            case .billing: SettingsCardPage(page: page) { StoreAccountCard(); SubscriptionCard() }
            case .about: AboutSettingsPage()
            case .stop: StopSettingsPage()
            }
        }
        .navigationTitle(page.title)
        .navigationBarTitleDisplayMode(.inline)
        #if targetEnvironment(macCatalyst)
        // Scrolled rows must not show through the pane header.
        .toolbarBackground(.visible, for: .navigationBar)
        #endif
    }
}

private struct AISettingsPage: View {
    @State private var accounts: [HarnessAccounts] = []

    var body: some View {
        SettingsCardPage(page: .ai) {
            HarnessAuthenticationList(accounts: $accounts)
            // Listed only for a seat that may use OpenCode; the title and state are the server's.
            RelocatedFeatureCard(featureIDs: ["openCodeCredit"])
            RateLimitFallbackView(accounts: accounts)
            MemoryBudgetView()
        }
    }
}

/// Hosts the existing card views of a category under the page head.
struct SettingsCardPage<Actions: View, Content: View>: View {
    let page: SettingsPage
    @ViewBuilder var actions: Actions
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                SettingsPageHeader(page: page) { actions }
                content
            }
            .frame(maxWidth: 620)
            .padding(20)
            .frame(maxWidth: .infinity)
        }
        // Keeps the last card clear of the floating tab bar.
        .contentMargins(.bottom, 32, for: .scrollContent)
        .background(Color(.systemGroupedBackground))
    }
}

extension SettingsCardPage where Actions == EmptyView {
    init(page: SettingsPage, @ViewBuilder content: () -> Content) {
        self.init(page: page, actions: { EmptyView() }, content: content)
    }
}

private struct ConnectionSettingsPage: View {
    @EnvironmentObject private var store: AppStore
    @State private var confirmingChange = false

    var body: some View {
        Form {
            Section { SettingsPageHeader(page: .connection) }.listRowBackground(Color.clear)
            Section {
                LabeledContent("ログイン方法", value: store.usesServerSessions ? "このサーバーのログイン" : store.authMode == "cloudflare" ? "Cloudflare Access" : "同じネットワークから直接").foregroundStyle(.primary, BellTheme.muted)
            }
            if store.usesHomeSessions { HomeSessionsSection(model: store.homeSessions) }
            if store.usesServerSessions { ServerSessionsSection(model: store.serverSessions) }
            RelocatedFeatureFormSection(header: String(localized: "外部からのアクセス"), featureID: "cloudflare")
            Section {
                Button("別のサーバーにつなぎ直す", systemImage: "arrow.triangle.2.circlepath") { confirmingChange = true }
                    .accessibilityIdentifier("connection-change-server")
            }
            if store.authMode == "cloudflare" || store.usesServerSessions {
                Section {
                    Button("ログアウト", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) {
                        Task { await store.signOut() }
                    }
                }
            }
        }
        .settingsSubPage()
        .confirmationDialog("接続先を変えますか？", isPresented: $confirmingChange, titleVisibility: .visible) {
            Button("接続先を変える", role: .destructive) { Task { await store.changeServer() } }
            Button("やめる", role: .cancel) { }
        } message: {
            Text("この端末の通知も止まります。サーバーの会話や設定は消えません。")
        }
    }
}

private struct DisplaySettingsPage: View {
    @AppStorage(ConversationOpening.storageKey) private var opening = ConversationOpening.rise
    @EnvironmentObject private var store: AppStore
    @State private var language = AppLanguage.selected()
    /// A second choice is not taken until the answer.
    @StateObject private var aiLanguageSave = StateMachineRunner("ai-language-save.machine.json")
    @State private var chosenAILanguage = ""
    private var savingAILanguage: Bool { aiLanguageSave.isIn("saving") }
    @State private var aiLanguageError: String?

    var body: some View {
        Form {
            Section { SettingsPageHeader(page: .display) }.listRowBackground(Color.clear)
            Section {
                Picker("言語", selection: $language) {
                    Text("端末の言語に合わせる").tag(String?.none)
                    ForEach(AppLanguage.supported, id: \.self) { Text(AppLanguage.autonym($0)).tag(String?.some($0)) }
                }
                .accessibilityIdentifier("settings-language")
                .onChange(of: language) { _, next in
                    AppLanguage.select(next)
                    // Server texts (setup, errors, lists) come back in the new Accept-Language at once.
                    Task { try? await store.refresh(); try? await store.refreshSettings() }
                }
            } header: {
                BellSectionHeader(String(localized: "言語"))
            }
            if let stored = store.owner?.language {
                Section {
                    Picker("AIが話す言語", selection: Binding(get: { savingAILanguage ? chosenAILanguage : stored }, set: { saveAILanguage($0) })) {
                        Text("自分が書いた言語に合わせる").tag("")
                        ForEach(AppLanguage.supported, id: \.self) { Text(AppLanguage.autonym($0)).tag($0) }
                    }
                    .disabled(savingAILanguage)
                    .accessibilityIdentifier("settings-ai-language")
                    if let aiLanguageError { SettingsBanner(message: aiLanguageError) }
                } header: {
                    BellSectionHeader(String(localized: "AIが話す言語"))
                } footer: {
                    Text("会話、承認の申請、工程の表題に使います。AI同士のやりとりは英語です。作業中のAIは、その作業が終わった後の会話から変わります。")
                        .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                }
            }
            Section {
                Picker("会話の開き方", selection: $opening) {
                    Text("下から順に浮き上がる").tag(ConversationOpening.rise)
                    Text("フェードインだけ").tag(ConversationOpening.fade)
                }
                .pickerStyle(.inline)
            } header: {
                BellSectionHeader(String(localized: "会話の開き方"))
            } footer: { Group {
                Text("会話を開き直すと反映します。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
            }
            RelocatedFeatureFormSection(header: String(localized: "会話の表示機能"), featureID: "thinkingDisplay")
        }
        .settingsSubPage()
    }

    private func saveAILanguage(_ id: String) {
        guard id != store.owner?.language, aiLanguageSave.take("CHOSEN") else { return }
        chosenAILanguage = id
        aiLanguageError = nil
        Task {
            let error = await store.chooseOwnerLanguage(id)
            aiLanguageError = error.map(BellAPIError.operationFailureMessage)
            aiLanguageSave.take("ANSWERED")
        }
    }
}

/// 通知: the page says which of four states this device is in and offers only that state's one button.
private struct NotificationSettingsPage: View {
    @EnvironmentObject private var store: AppStore
    @ObservedObject private var notifications = BellNotifications.shared
    @State private var editingServerFeature: FeatureSetting?

    private var state: NotificationState {
        .decide(serverEnabled: store.notificationsEnabled, authorization: notifications.authorization, registered: notifications.registered)
    }

    var body: some View {
        SettingsCardPage(page: .notifications) {
            switch state {
            case .serverOff:
                // The server feature editor opens directly; without that feature (an older server) there is nothing to press.
                if let setting = store.featureSettings.first(where: { $0.id == "notifications" }) {
                    SettingsMainButton(title: String(localized: "サーバーで通知を使う"), identifier: "notifications-server") { editingServerFeature = setting }
                }
            case .osOff:
                SettingsMainButton(title: String(localized: "端末の通知設定を開く"), identifier: "notifications-os-settings") {
                    if let url = URL(string: UIApplication.openNotificationSettingsURLString) { UIApplication.shared.open(url) }
                }
            case .unregistered:
                VStack(alignment: .leading, spacing: 8) {
                    SettingsMainButton(title: notifications.registering ? String(localized: "登録しています…") : String(localized: "この端末で受け取る"), identifier: "notifications-activate") {
                        Task { await store.activateNotifications() }
                    }
                    .disabled(notifications.registering)
                    if let failure = notifications.failure { SettingsBanner(message: failure, detail: notifications.errorText) }
                }
            case .registered:
                EmptyView()
            }
        } content: {
            Text("本文や秘密の値は通知に表示しません。").font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                .frame(maxWidth: .infinity, alignment: .leading)
            RelocatedFeatureCard(featureIDs: ["notifications"])
            LatticeReminderDefaultCard()
        }
        .task { await notifications.refreshAuthorization() }
        .sheet(item: $editingServerFeature) { FeatureSettingSheet(setting: $0).environmentObject(store).bellEditorSheet() }
    }
}

private struct IntegrationsSettingsPage: View {
    var body: some View {
        SettingsCardPage(page: .integrations) {
            RelocatedFeatureCard(
                featureIDs: ["onePassword", "callBridge"],
                emptyText: String(localized: "このサーバーでは外部連携を設定できません。")
            )
        }
    }
}

private struct AdvancedSettingsPage: View {
    @EnvironmentObject private var home: SettingsHomeState

    var body: some View {
        SettingsCardPage(page: .advanced) {
            if home.exclusions == .unreadable {
                SettingsMainButton(title: String(localized: "読み直す"), identifier: "exclusions-reload") { Task { await home.loadExclusions() } }
            }
        } content: {
            RunningExclusionsPage()
            RelocatedFeatureCard(advancedOnly: true)
        }
    }
}

private struct AboutSettingsPage: View {
    var body: some View {
        Form {
            Section { SettingsPageHeader(page: .about) }.listRowBackground(Color.clear)
            Section { LabeledContent("アプリの版", value: SettingsPage.versionText).foregroundStyle(.primary, BellTheme.muted) }
            Section {
                LabeledContent("運営", value: "kitepon.dev").foregroundStyle(.primary, BellTheme.muted)
                LabeledContent("お問い合わせ", value: BillingStore.configuration.supportEmail).foregroundStyle(.primary, BellTheme.muted)
                Link("利用規約", destination: AppLanguage.sitePage(BillingStore.configuration.termsUrl))
                Link("プライバシー方針", destination: AppLanguage.sitePage(BillingStore.configuration.privacyPolicyUrl))
                Link("特定商取引法に基づく表記", destination: URL(string: "https://kitepon.dev/specified-commercial-transactions/#bellteam")!)
            }
        }
        .settingsSubPage()
    }
}

/// 全体停止: the destructive switch, on its own red page.
private struct StopSettingsPage: View {
    @EnvironmentObject private var store: AppStore

    var body: some View {
        Form {
            Section { SettingsPageHeader(page: .stop) }.listRowBackground(Color.clear)
            Section {
                if let control = store.aiControl {
                    Toggle(isOn: Binding(
                        get: { store.aiControl?.paused ?? control.paused },
                        set: { paused in Task { await store.setAIControlPaused(paused) } }
                    )) {
                        Label("全員のAIを止める", systemImage: "stop.circle.fill").foregroundStyle(BellTheme.danger)
                    }
                    .toggleStyle(.switch)
                    .tint(.red)
                    .disabled(store.aiControlUpdating)
                    .accessibilityIdentifier("ai-control-toggle")
                    if control.state == .unconfirmed && !control.unconfirmedBotIds.isEmpty {
                        Text("止まったことを確かめられなかったメンバー: \(control.unconfirmedBotIds.count)人")
                            .font(BellTheme.detailFont)
                            .foregroundStyle(BellTheme.danger)
                    }
                    if control.state == .stopping || control.state == .unconfirmed {
                        Button("状態を更新") { Task { await store.refreshAIControl() } }
                            .disabled(store.aiControlLoading || store.aiControlUpdating)
                            .accessibilityIdentifier("ai-control-refresh")
                    }
                } else if !store.aiControlLoading {
                    SettingsBanner(message: String(localized: "全体停止の状態を読み込めませんでした。接続を確かめて、再確認してください。"))
                    Button("状態を再確認") { Task { await store.refreshAIControl() } }
                        .accessibilityIdentifier("ai-control-refresh")
                }
                if store.aiControlLoading || store.aiControlUpdating { ProgressView() }
                if let error = store.aiControlError, store.aiControl != nil {
                    SettingsBanner(message: String(localized: "操作できませんでした。少し待ってから、もう一度試してください。"), detail: error)
                }
            } footer: { Group {
                Text("ONにすると全メンバーへ停止の指示を送り、新しい依頼を受け付けなくなります。会話を読むことはできます。").font(BellTheme.secondaryFont) }.foregroundStyle(BellTheme.muted)
            }
        }
        .settingsSubPage()
        .task { await store.refreshAIControl() }
    }
}

private struct OwnerRequest: Encodable {
    let name: String
    let profile: String
    let avatar: String
    let xUrl: String
    let githubUrl: String
    let links: [OwnerLinkRequest]
}
private struct OwnerLinkRequest: Encodable {
    let label: String
    let url: String
}
private struct LinkDraft {
    var label: String
    var url: String
}

/// プロフィール: the Owner only (`PATCH /api/owner`). The team rules are their own item (UserRulesPage).
private struct ProfileEditor: View {
    @EnvironmentObject private var store: AppStore
    @State private var name = ""
    @State private var profile = ""
    @State private var xUrl = ""
    @State private var githubUrl = ""
    @State private var avatar = ""
    @State private var links: [LinkDraft] = []
    @State private var cropSource: AvatarCropSource?
    @StateObject private var machine = StateMachineRunner("profile-save.machine.json")
    @State private var errorText: String?

    var body: some View {
        Form {
            Section { SettingsPageHeader(page: .profile) }
                .listRowBackground(Color.clear)
            Section(header: BellSectionHeader(String(localized: "あなた"))) {
                HStack {
                    Spacer()
                    AvatarImagePicker(onSelect: { cropSource = AvatarCropSource(image: $0) },
                                      onFailure: { errorText = String(localized: "画像を読み込めませんでした。") }) {
                        VStack(spacing: 8) {
                            AvatarView(name: name, avatar: avatar, color: BellTheme.violet, size: 74)
                            Text("写真を変更").font(.caption)
                        }
                    }
                    Spacer()
                }
                .padding(.vertical, 8)
                TextField("名前", text: $name, prompt: BellTheme.prompt("名前"))
                TextField("プロフィール", text: $profile, prompt: BellTheme.prompt("プロフィール"), axis: .vertical).lineLimit(3...8)
            }
            Section(header: BellSectionHeader(String(localized: "リンク"))) {
                TextField("XのURL", text: $xUrl, prompt: BellTheme.prompt("XのURL")).textInputAutocapitalization(.never)
                TextField("GitHubのURL", text: $githubUrl, prompt: BellTheme.prompt("GitHubのURL")).textInputAutocapitalization(.never)
                ForEach(links.indices, id: \.self) { index in
                    VStack(spacing: 8) {
                        TextField("名前", text: $links[index].label, prompt: BellTheme.prompt("名前"))
                        TextField("URL", text: $links[index].url, prompt: BellTheme.prompt("URL"))
                            .textInputAutocapitalization(.never)
                    }
                }
                .onDelete { links.remove(atOffsets: $0) }
                Button("リンクを追加", systemImage: "plus") {
                    links.append(LinkDraft(label: "", url: ""))
                }
            }
            // The result of 保存 appears right under it.
            Section {
                SettingsMainButton(title: String(localized: "保存"), busyTitle: String(localized: "保存しています…"), busy: machine.isIn("saving"), identifier: "profile-save") { Task { await save() } }
                    .settingsButtonRow()
                if let errorText { SettingsBanner(message: errorText) }
                if machine.isIn("saved") { Label("プロフィールを保存しました", systemImage: "checkmark.circle.fill").foregroundStyle(BellTheme.success) }
            }
        }
        // The Mac detail column insets a Form on the right only; the cards then touch the divider.
        #if targetEnvironment(macCatalyst)
        .contentMargins(.horizontal, 20, for: .scrollContent)
        #endif
        .settingsSubPage()
        .navigationTitle("プロフィール")
        .navigationBarTitleDisplayMode(.inline)
        .task { load() }
        .sheet(item: $cropSource) { source in
            AvatarCropEditor(image: source.image) { avatar = $0 }
        }
    }

    private func load() {
        name = store.owner?.name ?? ""
        profile = store.owner?.profile ?? ""
        xUrl = store.owner?.xUrl ?? ""
        githubUrl = store.owner?.githubUrl ?? ""
        avatar = store.owner?.avatar ?? ""
        links = (store.owner?.links ?? []).map { LinkDraft(label: $0.label, url: $0.url) }
    }

    private func save() async {
        guard !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            errorText = String(localized: "名前を入力してください。"); return
        }
        machine.take("SAVE")
        errorText = nil
        defer { machine.take("FAILED") }
        do {
            let body = OwnerRequest(name: name, profile: profile, avatar: avatar, xUrl: xUrl,
                                    githubUrl: githubUrl,
                                    links: links.map { OwnerLinkRequest(label: $0.label, url: $0.url) })
            let _: OwnerResponse = try await store.api.patch("/api/owner", body: body)
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error); return
        } catch {
            errorText = String(localized: "プロフィールを保存できませんでした。入力は残っています。\(BellAPIError.operationFailureMessage(error))")
            store.api.diagnostics.report(error, path: "/api/owner", method: nil, observation: .write)
            return
        }
        // The Owner is saved from here on: a failure below says so instead of reading as an unsaved profile.
        do {
            try await store.refresh(origin: .ownerSave)
            machine.take("SAVED")
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            errorText = String(localized: "プロフィールは保存しました。画面の表示を更新できませんでした。\(BellAPIError.operationFailureMessage(error))")
            store.api.diagnostics.report(error, path: "/api/owner", method: "GET", observation: .read(error, retainedData: store.owner != nil))
        }
    }
}

/// Wraps its children into rows like text: the same flow on every page (badges in one row when they fit, a second row when not).
struct SettingsFlowLayout: Layout {
    var spacing: CGFloat = 8

    private func rows(_ width: CGFloat, _ subviews: Subviews) -> [(origin: CGPoint, size: CGSize)] {
        var result: [(CGPoint, CGSize)] = []
        var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { y += rowHeight + spacing; x = 0; rowHeight = 0 }
            result.append((CGPoint(x: x, y: y), size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        return result
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let placed = rows(proposal.width ?? .infinity, subviews)
        return CGSize(width: placed.map { $0.origin.x + $0.size.width }.max() ?? 0, height: placed.map { $0.origin.y + $0.size.height }.max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, place) in zip(subviews, rows(bounds.width, subviews)) {
            view.place(at: CGPoint(x: bounds.minX + place.origin.x, y: bounds.minY + place.origin.y), proposal: ProposedViewSize(place.size))
        }
    }
}
