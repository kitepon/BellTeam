import SwiftUI

// 1枚の工程表。広い面（Mac・iPad）は レール・レーン・接続の3列、iPhoneは 接続 → 工程の縦の流れ。
// 画面・導線・動きは docs/architecture/modules/lattice/screen-spec.md、Apple側の部品は docs/architecture/modules/apple/lattice-chart.md。

struct LatticeChartScreen: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #if targetEnvironment(macCatalyst)
    @Environment(\.openWindow) private var openWindow
    #endif
    @StateObject private var model: LatticeChartModel
    @ObservedObject var list: LatticeChartsModel
    let returnTab: Int
    /// 別の工程表へ（nilは一覧へ）。
    let switchTo: (String?) -> Void
    /// Opens another chart at one of its cards (工程へ移動 of a 接続 row on a task of another chart).
    let openCard: (String, String) -> Void
    /// Leaves a chart that cannot be shown (not found, older server, unavailable) for the root 一覧; back does not return to it.
    let leave: () -> Void
    @State private var selected: String?
    @State private var focus: String?
    @State private var scrollTarget: String?
    @State private var grouping = LatticeGrouping.depth
    /// ツリー / 担当：アプリを開いている間は残す。詳細・強調・送り先（上の@State）は切り替えても引き継ぐ。
    @SceneStorage("lattice-center") private var center = LatticeCenter.tree
    /// 広い面の接続：既定は閉じて右端のつまみ（Owner 2026-11-14）。開いたかはアプリを開いている間だけ残す。
    @SceneStorage("lattice-waits-open") private var waitsOpen = false
    @State private var page: String?
    @State private var detent: PresentationDetent = .medium
    @State private var switching = false
    @State private var showingSettings = false
    /// iPhone tree: the card shown over its icon (a98 Peek); tapping it opens 詳細.
    @State private var peek: String?
    /// The chart rows' own height in the switcher; the list shows at most `switchListMaximum` of it and scrolls the rest.
    @State private var switchRowsHeight: CGFloat = 0
    static let switchListMaximum: CGFloat = 440
    /// 広い面で札へ送る時の目印。段の境目を名前の列の縁にそろえ、札が列の下で字の途中から切れて見えないようにする。
    @State private var columnAnchor = CGPoint.zero
    /// 図面の道のり：工程表を開いている間は残す。
    @StateObject private var diagrams: DiagramModel
    /// 「図面で見る」の前に出していた中央。
    @State private var visitOrigin = LatticeCenter.tree
    @Namespace private var namespace

    init(projectId: String, list: LatticeChartsModel, returnTab: Int, initialCard: String? = nil,
         switchTo: @escaping (String?) -> Void, openCard: @escaping (String, String) -> Void, leave: @escaping () -> Void) {
        _model = StateObject(wrappedValue: LatticeChartModel(projectId: projectId))
        _diagrams = StateObject(wrappedValue: DiagramModel(projectId: projectId))
        self.list = list
        self.returnTab = returnTab
        self.switchTo = switchTo
        self.openCard = openCard
        self.leave = leave
        _selected = State(initialValue: initialCard)
        #if DEBUG
        if let card = LatticeDebugOpen.card { _selected = State(initialValue: card) }
        if let center = LatticeDebugOpen.center { _center = SceneStorage(wrappedValue: center, "lattice-center") }
        #endif
    }

    /// The chart's own width. A wide body wider than its column is centred over its edges: on the iPad its rail then lay
    /// under the sidebar and took the sidebar's touches (Owner 2026-11-14). Below `wideMinimum` the chart uses the iPhone flow.
    @State private var width = CGFloat.greatestFiniteMagnitude
    /// Rail 78 + a usable center + the open 接続 350, and the two-row top bar.
    static let wideMinimum: CGFloat = 760
    private var wide: Bool { sizeClass == .regular && width >= Self.wideMinimum }
    private var summary: LatticeChartSummary? { list.charts.first { $0.projectId == model.projectId } }
    private var coordinatorId: String? { list.coordinatorBotId }
    /// いま開いている工程表の名前。読めたsnapshotがあればその名前、無ければ一覧の名前。
    private var title: String {
        if let snapshot = model.snapshot { return store.latticeChartName(name: snapshot.name, createdBy: snapshot.createdBy) }
        return summary.map(store.latticeChartName) ?? LatticeChartName.unnamed
    }
    private var chat: LatticeChatOpener {
        #if targetEnvironment(macCatalyst)
        LatticeChatOpener(store: store, returnTab: returnTab, openWindow: openWindow)
        #else
        LatticeChatOpener(store: store, returnTab: returnTab)
        #endif
    }

    var body: some View {
        // The width the column offers (GeometryReader takes exactly that), not the chart's own: an over-wide chart would measure itself.
        GeometryReader { proxy in
            ZStack {
                LatticePalette.canvas.ignoresSafeArea()
                content
            }
            // Leading: anything still wider than the column runs off the trailing edge, never under the sidebar.
            .frame(width: proxy.size.width, height: proxy.size.height, alignment: .topLeading)
            .onChange(of: proxy.size.width, initial: true) { _, value in width = value }
        }
        .accessibilityIdentifier("lattice-chart")
        .overlay(alignment: .top) {
            if model.connection == .reconnecting {
                LatticeNoticePill(text: LatticeText.reconnect)
                    .padding(.top, wide ? 70 : 60)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .accessibilityIdentifier("lattice-reconnecting")
            }
        }
        .animation(.spring(response: 0.45, dampingFraction: 0.82), value: model.connection)
        .toolbar(.hidden, for: .navigationBar)
        // The bar is hidden, but the title is the label of the back button on the 一覧 pushed over this chart.
        .navigationTitle(title)
        .sheet(isPresented: $showingSettings) {
            LatticeReminderSettingsSheet(title: title, chart: model, leave: leave)
        }
        .onChange(of: store.serverURL) { _, _ in showingSettings = false }
        .onChange(of: store.owner?.name, initial: true) { _, name in LatticePerson.ownerName = name }
        .task(id: "\(scenePhase == .active)-\(store.serverURL?.absoluteString ?? "")-\(store.api.sessionToken != nil)") {
            // 背景へ回る・窓を閉じる時は接続を閉じ、戻ったら最新の一枚から描き直す。
            guard scenePhase == .active else { return }
            model.coordinator = coordinatorId
            model.reduceMotion = reduceMotion
            await model.run(api: store.api)
        }
        .onChange(of: coordinatorId) { _, id in model.setCoordinator(id) }
        // a457: 過去ログ reads the closed trees only while it is open; leaving it drops the pages.
        .task(id: center == .history && scenePhase == .active) {
            if center == .history && scenePhase == .active { await model.openHistory(api: store.api) } else { model.closeHistory() }
        }
        // A chart without 図面 shows ツリー.
        .onChange(of: model.snapshot.map(\.hasDiagrams), initial: true) { _, has in
            if has == false, center == .diagram { center = .tree }
        }
        .onChange(of: model.snapshot?.version) { _, _ in Task { await model.historyMayHaveChanged(api: store.api) } }
    }

    @ViewBuilder private var content: some View {
        switch model.connection {
        case .notFound:
            LatticeEmptyState(symbol: "questionmark.folder", title: LatticeText.notFound, detail: "",
                              action: (String(localized: "一覧へ戻る"), { leave() }))
        case .unsupported:
            LatticeEmptyState(symbol: "camera.macro", title: LatticeText.oldServer, detail: LatticeText.oldServerNext,
                              action: (String(localized: "閉じる"), { leave() }))
        case .failed:
            LatticeEmptyState(symbol: "person.crop.circle.badge.exclamationmark", title: LatticeText.login, detail: "")
        default:
            if let snapshot = model.snapshot, let layout = model.layout {
                TimelineView(.periodic(from: .now, by: 30)) { timeline in
                    if wide { wideBody(snapshot, layout, now: timeline.date) } else { compactBody(snapshot, layout, now: timeline.date) }
                }
            } else {
                ProgressView().controlSize(.large)
            }
        }
    }

    // MARK: Shared pieces

    private func loadDecision(_ card: LatticeCard) async -> LatticeDecision? { await model.decision(for: card, api: store.api) }

    private func person(_ botId: String?) -> LatticePerson? {
        if let found = LatticePerson.lookup(model.snapshot)(botId), found.known { return found }
        guard let botId, !botId.isEmpty else { return nil }
        if let bot = store.bots.first(where: { $0.id == botId }) {
            return LatticePerson(botId: botId, name: bot.displayName, color: bot.color, known: true)
        }
        return LatticePerson(botId: botId, name: LatticePerson.unknownName, color: "unknown", known: false)
    }

    /// 工程表の切り替え（note 01）。Macでも見出しを崩さないよう、押すと一覧の小窓を出すボタンにする。
    private var switcher: some View {
        Button { switching = true } label: {
            HStack(spacing: 8) {
                if summary?.isCoordinator ?? (model.snapshot?.coordinator == true) {
                    Image(systemName: "crown.fill").font(.system(size: 12)).foregroundStyle(LatticePalette.amber)
                }
                Text(title).font(.system(size: 15, weight: .bold)).foregroundStyle(LatticePalette.ink).lineLimit(1)
                if summary?.isCoordinator ?? (model.snapshot?.coordinator == true),
                   let coordinator = person(model.snapshot?.createdBy ?? summary?.createdBy) {
                    Rectangle().fill(LatticePalette.line).frame(width: 1, height: 14)
                    Text("統括").font(.system(size: 12)).foregroundStyle(LatticePalette.muted)
                    LatticeAvatar(person: coordinator, size: 18)
                    Text(coordinator.name).font(.system(size: 13, weight: .semibold)).foregroundStyle(LatticePalette.ink).lineLimit(1)
                }
                Image(systemName: "chevron.up.chevron.down").font(.system(size: 10, weight: .semibold)).foregroundStyle(LatticePalette.muted)
            }
            .padding(.horizontal, 12).padding(.vertical, 8)
            .background(LatticePalette.surface.opacity(0.85), in: Capsule())
            .overlay(Capsule().stroke(LatticePalette.line.opacity(0.7), lineWidth: 0.5))
        }
        .buttonStyle(LatticePressStyle())
        .popover(isPresented: $switching) {
            VStack(alignment: .leading, spacing: 2) {
                // Many charts run past the screen edge (Owner iPad 2026-11-14, ~25 charts): the rows scroll, すべての工程表 stays below.
                ScrollView {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(list.listed) { chart in
                            switchRow(store.latticeChartName(chart), symbol: chart.isCoordinator ? "crown.fill" : "square.stack.3d.up",
                                      detail: "\(chart.done)/\(chart.total)", current: chart.projectId == model.projectId) {
                                switching = false
                                if chart.projectId != model.projectId { switchTo(chart.projectId) }
                            }
                        }
                    }
                    .background(GeometryReader { proxy in
                        Color.clear.onChange(of: proxy.size.height, initial: true) { _, value in switchRowsHeight = value }
                    })
                }
                .scrollBounceBehavior(.basedOnSize)
                .frame(height: min(switchRowsHeight, Self.switchListMaximum))
                .accessibilityIdentifier("lattice-switcher-list")
                Divider().padding(.vertical, 4)
                switchRow(String(localized: "すべての工程表"), symbol: "square.grid.2x2", detail: "", current: false) { switching = false; switchTo(nil) }
            }
            .padding(8)
            .frame(width: 260)
            .presentationCompactAdaptation(.popover)
        }
        .accessibilityIdentifier("lattice-switcher")
        .accessibilityLabel("工程表を切り替える、いまは\(title)")
    }

    /// 工程表の一覧を開く1つのボタン。iPhoneは見出しの右、広い面は上の帯の一番左（Owner 2026-11-14）。
    private var allChartsButton: some View {
        Button { switchTo(nil) } label: {
            Image(systemName: "square.stack.3d.up").font(.system(size: 15, weight: .semibold))
                .frame(width: 38, height: 38)
                .background(LatticePalette.surface.opacity(0.85), in: Circle())
                .overlay(Circle().stroke(LatticePalette.line.opacity(0.7), lineWidth: 0.5))
        }
        .accessibilityLabel("すべての工程表")
        .accessibilityIdentifier("lattice-back-to-list")
    }

    private var settingsButton: some View {
        Button { showingSettings = true } label: {
            Image(systemName: "gearshape").font(.system(size: 15, weight: .semibold))
                .frame(width: 38, height: 38)
                .background(LatticePalette.surface.opacity(0.85), in: Circle())
                .overlay(Circle().stroke(LatticePalette.line.opacity(0.7), lineWidth: 0.5))
        }
        .accessibilityLabel("工程表の設定")
    }

    private func switchRow(_ title: String, symbol: String, detail: String, current: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: symbol).font(.system(size: 13)).foregroundStyle(symbol == "crown.fill" ? LatticePalette.amber : LatticePalette.muted)
                    .frame(width: 18)
                Text(title).font(.system(size: 14, weight: current ? .bold : .regular)).foregroundStyle(LatticePalette.ink)
                Spacer()
                Text(detail).font(.system(size: 12)).monospacedDigit().foregroundStyle(LatticePalette.muted)
                if current { Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)).foregroundStyle(BellTheme.violet) }
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private var livePill: some View {
        let live = model.connection == .live
        return HStack(spacing: 6) {
            Circle().fill(live ? LatticePalette.live : LatticePalette.muted).frame(width: 7, height: 7)
            Text(live ? "ライブ" : "再接続中").font(.system(size: 12, weight: .semibold))
        }
        .foregroundStyle(live ? LatticePalette.liveText : LatticePalette.muted)
        .padding(.horizontal, 10).padding(.vertical, 5)
        .background((live ? LatticePalette.live : LatticePalette.muted).opacity(0.12), in: Capsule())
    }

    private var centerPicker: some View {
        Picker(String(localized: "settings.display.title", defaultValue: "表示"), selection: $center) {
            ForEach(LatticeCenter.allCases.filter { $0 != .diagram || model.snapshot?.hasDiagrams == true }, id: \.self) { Text($0 == .history ? "\($0.title) \(LatticeHistory.count(model.snapshot))" : $0.title).tag($0) }
        }
        .pickerStyle(.segmented)
        // Each segment fits its own words everywhere: a fixed 240 pt split 「過去ログ 35」 to 「過去ログ 1…」 (Owner iPad and iPhone 2026-11-14).
        .fixedSize()
        .accessibilityIdentifier("lattice-center-picker")
    }

    @ViewBuilder private func notices(_ snapshot: LatticeChartSnapshot) -> some View {
        ForEach((snapshot.degraded ?? []).compactMap(LatticeText.degraded), id: \.self) { text in
            LatticeNoticePill(text: text).transition(.opacity)
        }
    }

    @ViewBuilder private func banner(_ snapshot: LatticeChartSnapshot) -> some View {
        if let banner = LatticeBanner.of(snapshot) {
            LatticeBannerView(banner: banner, talk: coordinatorId.map { id in { chat(id) } })
                .transition(.move(edge: .top).combined(with: .opacity))
        }
    }

    private func dims(_ snapshot: LatticeChartSnapshot) -> Bool { LatticeBanner.of(snapshot)?.dims == true || model.stale }

    private func unavailable() -> some View {
        LatticeEmptyState(symbol: "camera.macro", title: LatticeText.unavailable, detail: LatticeText.unavailableNext,
                          action: (String(localized: "一覧へ戻る"), { leave() }))
            .accessibilityIdentifier("lattice-unavailable")
    }

    private func select(_ id: String?, scroll: Bool = false) {
        withAnimation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.45, dampingFraction: 0.82)) { selected = id }
        if scroll, let id { scrollTarget = id }
    }

    // MARK: 図面

    private func diagramView(_ snapshot: LatticeChartSnapshot) -> some View {
        LatticeDiagramView(model: diagrams, lookup: person, detailOpen: selected != nil,
                           leaveVisit: {
                               let card = diagrams.path.task
                               diagrams.start(task: nil)
                               center = visitOrigin
                               select(card)
                           },
                           openTask: { openDiagramTask($0) })
    }

    /// 「図面で見る」: only for a card the server marks, on a chart with 図面.
    private func diagramAction(_ detail: LatticeDetail) -> (() -> Void)? {
        guard detail.card.diagram == true, model.snapshot?.hasDiagrams == true else { return nil }
        return {
            if center != .diagram { visitOrigin = center }
            diagrams.start(task: detail.card.id)
            selected = nil
            center = .diagram
        }
    }

    /// A card the snapshot no longer holds is found in the history pages.
    private func openDiagramTask(_ id: String) {
        guard model.snapshot?.cardList.contains(where: { $0.id == id }) != true else { select(id); return }
        Task {
            await model.openHistory(api: store.api)
            while !model.history.cards.contains(where: { $0.id == id }), model.history.canMore { await model.moreHistory(api: store.api) }
            select(id)
        }
    }

    // MARK: Wide (Mac, iPad)

    private func wideBody(_ snapshot: LatticeChartSnapshot, _ layout: LatticeLayout, now: Date) -> some View {
        let counts = LatticeCounts(snapshot)
        let rows = LatticeConnectionRow.rows(snapshot, now: now)
        let progress = HStack(spacing: 12) {
            LatticeRing(done: counts.done, total: counts.total, size: 34, line: 3.5, showsText: false)  // done/total is written beside it
            Text("\(counts.done)/\(counts.total)").font(.system(size: 15, weight: .bold)).monospacedDigit()
                + Text(" 完了").font(.system(size: 13)).foregroundColor(LatticePalette.muted)
            LatticeCounters(counts: counts, compact: false)
        }.fixedSize()
        return VStack(spacing: 0) {
            // One row when it fits, else the progress goes to a second row: the bar never grows wider than the chart.
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 12) { allChartsButton; switcher; livePill; centerPicker; notices(snapshot); Spacer(minLength: 12); progress; settingsButton }
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 12) { allChartsButton; switcher; livePill; centerPicker; Spacer(minLength: 0); settingsButton }
                    HStack(spacing: 12) { notices(snapshot); Spacer(minLength: 12); progress }
                }
            }
            .padding(.horizontal, 16).padding(.vertical, 10)
            .background(.bar)
            Divider()
            if snapshot.state == "unavailable" {
                unavailable()
            } else {
                HStack(spacing: 0) {
                    LatticeRail(items: railItems(snapshot, layout), focus: $focus, reduceMotion: reduceMotion)
                        .frame(width: 78)
                    Divider()
                    ZStack(alignment: .topTrailing) {
                        VStack(spacing: 0) {
                            banner(snapshot).padding([.horizontal, .top], 14)
                            Group {
                                if center == .tree {
                                    board(snapshot, LatticeLayout(LatticeStructure(snapshot), snapshot: snapshot, size: .cards), now: now, tree: true)
                                        .transition(.opacity)
                                } else if center == .diagram {
                                    diagramView(snapshot).padding(.top, 10).transition(.opacity)
                                } else if center == .history {
                                    historyBoard(snapshot, now: now).transition(.opacity)
                                } else {
                                    board(snapshot, layout, now: now).transition(.opacity)
                                }
                            }
                            .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.45, dampingFraction: 0.82), value: center)
                            .opacity(dims(snapshot) ? 0.55 : 1).saturation(dims(snapshot) ? 0.55 : 1)
                            // 盤に重ねない下の帯（重ねると最後の行・札を隠した。Owner 2026-11-14）。
                            if center != .diagram {
                                LatticeLegend().padding(.horizontal, 14).padding(.vertical, 10)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        if let id = selected {
                            GeometryReader { area in
                                LatticeDetailHost(detail: LatticeDetail(snapshot.merged(model.history), cardId: id, now: now)) { detail in
                                    LatticeDetailPanel(detail: detail, compact: false, height: area.size.height - 32, close: { select(nil) },
                                                       open: { select($0, scroll: true) }, openExternal: { openCard($0, $1) },
                                                       chat: { chat($0) }, loadDecision: loadDecision, showDiagram: diagramAction(detail))
                                        // A linked card opens at the top with everything folded.
                                        .id(id)
                                        .frame(width: 350)
                                        .background {
                                            // Opaque: cards behind must not show through the detail (Owner a110).
                                            RoundedRectangle(cornerRadius: 22, style: .continuous).fill(LatticePalette.surface)
                                                .shadow(color: .black.opacity(0.16), radius: 24, y: 10)
                                                .matchedGeometryEffect(id: id, in: namespace)
                                        }
                                        .overlay(RoundedRectangle(cornerRadius: 22, style: .continuous).stroke(.white.opacity(0.4), lineWidth: 0.5))
                                        .padding(16)
                                        .transition(.opacity)
                                }
                                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topTrailing)
                            }
                        }
                    }
                    Divider()
                    if waitsOpen {
                        LatticeConnectionPanel(rows: rows, chat: { chat($0) }, go: { goTo($0) }, close: { toggleWaits() })
                            .frame(width: 350)
                            .transition(.move(edge: .trailing).combined(with: .opacity))
                    } else {
                        LatticeConnectionHandle(count: rows.count, emphasized: rows.contains(where: \.emphasized), open: { toggleWaits() })
                            .transition(.opacity)
                    }
                }
            }
        }
        .animation(.spring(response: 0.45, dampingFraction: 0.82), value: snapshot.state)
    }

    private func toggleWaits() {
        withAnimation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.45, dampingFraction: 0.82)) { waitsOpen.toggle() }
    }

    /// 工程へ移動 of a 接続 row: a task of another chart opens that chart at that card; every other row goes to its own card.
    private func goTo(_ row: LatticeConnectionRow) {
        if let external = row.external { openCard(external.projectId, external.cardId) } else { select(row.card, scroll: true) }
    }

    private func railItems(_ snapshot: LatticeChartSnapshot, _ layout: LatticeLayout) -> [LatticeRail.Item] {
        layout.lanes.compactMap { lane in
            guard let person = lane.person, !person.lane, !person.isOwner else { return nil }  // only members are in the rail
            let mine = snapshot.cardList.filter { $0.owner == person.botId }
            return LatticeRail.Item(person: person,
                                    working: mine.contains { $0.status == .inProgress },
                                    blocked: mine.contains { $0.status == .blocked },
                                    ready: mine.contains { $0.status == .ready },
                                    connections: mine.filter { !$0.openConnections.isEmpty }.count)
        }
    }

    /// 過去ログ（広い面）：縦に送る一覧。送り先の札へ送る。
    private func historyBoard(_ snapshot: LatticeChartSnapshot, now: Date) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                historyView(snapshot, now: now, namespace: namespace)
                    .padding(20).frame(maxWidth: .infinity, alignment: .topLeading)
            }
            .onChange(of: scrollTarget) { _, target in
                guard let target else { return }
                scrollTarget = nil
                withAnimation(reduceMotion ? nil : .spring(response: 0.5, dampingFraction: 0.85)) { proxy.scrollTo(target, anchor: .center) }
            }
        }
    }

    private func historyView(_ snapshot: LatticeChartSnapshot, now: Date, namespace: Namespace.ID?) -> some View {
        let merged = snapshot.merged(model.history)
        return LatticeHistoryView(snapshot: merged, feed: model.history, now: now, lookup: LatticePerson.lookup(merged), focus: focus, selected: selected,
                                  namespace: namespace, select: { select($0) },
                                  more: { Task { await model.moreHistory(api: store.api) } },
                                  retry: { Task { await model.retryHistory(api: store.api) } })
    }

    /// ツリー。選択・強調・送り先は担当のレーンと同じ（切り替えても引き継ぐ）。
    /// レーンと札と線。左の名前の列は横に送っても残る（note 04）：横に送る盤の上に、不透明な名前の列を重ねる。
    /// 盤の札は名前の列の下へ潜り、列の縁で字の途中から切れて見えない。右端は送りのつまみに掛からない余白を取る。
    /// `tree`: the ツリー of the wide layout (a98): the same cards, edges and chips at `LatticeStructure` places, no lanes.
    private func board(_ snapshot: LatticeChartSnapshot, _ layout: LatticeLayout, now: Date, tree: Bool = false) -> some View {
        let lookup = LatticePerson.lookup(snapshot)
        let cards = Dictionary(snapshot.cardList.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let highlighted: Set<String>? = focus.map { focus in Set(snapshot.cardList.filter { $0.owner == focus }.map(\.id)) }
        let chips = chipPlacements(snapshot, layout, lookup: lookup, cards: cards)
        let width = layout.size.width + 40
        let height = layout.size.height + 56
        return ScrollViewReader { proxy in
            ScrollView(.vertical) {
                ZStack(alignment: .topLeading) {
                    ScrollView(.horizontal) {
                        ZStack(alignment: .topLeading) {
                            Color.clear.contentShape(Rectangle())
                                .onTapGesture { focus = nil; select(nil) }
                            ForEach(0..<layout.columns, id: \.self) { depth in
                                Text("\(depth + 1)段目").font(.system(size: 12, weight: .medium)).foregroundStyle(LatticePalette.muted)
                                    .position(x: layout.columnCenter(depth), y: 16)
                            }
                            ForEach(layout.lanes) { lane in
                                RoundedRectangle(cornerRadius: 16, style: .continuous)
                                    .fill(laneFill(lane))
                                    .frame(width: layout.size.width - 16, height: lane.height)
                                    .position(x: 8 + (layout.size.width - 16) / 2, y: lane.y + lane.height / 2)
                            }
                            LatticeEdgesLayer(snapshot: snapshot, layout: layout, lookup: lookup, highlighted: highlighted,
                                              oldest: snapshot.oldestTreeIDs, animate: !reduceMotion && model.connection == .live)
                                .frame(width: layout.size.width, height: layout.size.height)
                                .allowsHitTesting(false)
                            ForEach(snapshot.cardList) { card in
                                if let frame = layout.frames[card.id] {
                                    cardButton(card, producer: lookup(card.owner), frame: frame, highlighted: highlighted, now: now,
                                               identifier: tree ? "lattice-tree-box-\(card.id)" : "lattice-card-\(card.id)",
                                               oldest: snapshot.oldest(card.id))
                                }
                            }
                            ForEach(chips, id: \.id) { chip in
                                LatticeEdgeChip(person: chip.maker, text: chip.text, blocked: chip.blocked)
                                    .frame(width: chip.frame.width, height: chip.frame.height)
                                    .position(x: chip.frame.midX, y: chip.frame.midY)
                                    .opacity(highlighted == nil || chip.involves(focus) ? 1 : 0.25)
                                    .allowsHitTesting(false)
                            }
                            Color.clear.frame(width: 1, height: 1).id(Self.columnAnchorID)
                                .position(x: columnAnchor.x + 0.5, y: columnAnchor.y)
                        }
                        .frame(width: width, height: height)
                    }
                    // 窓より広い盤の右端は切り口でなく薄れて見せ、続きが右にあると分かるようにする（送りのつまみにも掛けない）。
                    .mask(HStack(spacing: 0) {
                        Color.black
                        LinearGradient(colors: [.black, .black.opacity(0)], startPoint: .leading, endPoint: .trailing).frame(width: 36)
                    })
                    // 名前の列：画面の地の色で塗りつぶしてからレーンの色を重ねる（下を通る札を隠す）。ツリーにはレーンが無い。
                    if !tree { ZStack(alignment: .topLeading) {
                        LatticePalette.canvas
                        ForEach(layout.lanes) { lane in
                            LatticeLaneLabel(person: lane.person, coordinator: lane.person?.botId == coordinatorId)
                                .frame(width: LatticeLayout.labelWidth, height: lane.height)
                                .background(laneFill(lane), in: UnevenRoundedRectangle(
                                    topLeadingRadius: 16, bottomLeadingRadius: 16, bottomTrailingRadius: 0, topTrailingRadius: 0, style: .continuous))
                                .position(x: 8 + LatticeLayout.labelWidth / 2, y: lane.y + lane.height / 2)
                        }
                    }
                    .frame(width: LatticeLayout.labelWidth + 8, height: height, alignment: .topLeading)
                    .shadow(color: .black.opacity(0.06), radius: 6, x: 3) }
                }
                .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.45, dampingFraction: 0.82), value: snapshot)
            }
            .onChange(of: scrollTarget) { _, target in
                guard let target else { return }
                scrollTarget = nil
                reveal(target, layout: layout, proxy: proxy, animated: true)
            }
            .onAppear {
                if let selected { reveal(selected, layout: layout, proxy: proxy, animated: false) }
            }
        }
        .modifier(LatticeTreeContainer(tree: tree))
    }

    private static let columnAnchorID = "lattice-column-anchor"

    /// 札の一つ前の段を名前の列のすぐ右に置き（札は詳細の面より左に来る）、札の高さを縦の中央へ。
    private func reveal(_ id: String, layout: LatticeLayout, proxy: ScrollViewProxy, animated: Bool) {
        guard let frame = layout.frames[id] else { return }
        let depth = Int(((frame.minX - layout.left) / LatticeLayout.column).rounded())
        columnAnchor = CGPoint(x: CGFloat(max(0, depth - 1)) * LatticeLayout.column, y: frame.midY)
        DispatchQueue.main.async {
            withAnimation(animated ? .spring(response: 0.5, dampingFraction: 0.85) : nil) {
                proxy.scrollTo(Self.columnAnchorID, anchor: UnitPoint(x: 0, y: 0.5))
            }
        }
    }

    private func laneFill(_ lane: LatticeLayout.Lane) -> Color {
        LatticePalette.lane.opacity(focus != nil && lane.person?.botId == focus ? 1 : 0.65)
    }

    private func cardButton(_ card: LatticeCard, producer: LatticePerson?, frame: CGRect, highlighted: Set<String>?, now: Date,
                            identifier: String, oldest: LatticeOldest) -> some View {
        LatticeCardView(card: card, producer: producer, selected: selected == card.id, now: now,
                        completedAt: model.completedAt[card.id], reduceMotion: reduceMotion, oldest: oldest)
            .frame(width: frame.width, height: frame.height)
            .background {
                // 選ばれていない札だけが、詳細の面へ育つ元の形を持つ（matchedGeometryEffect）。
                if selected != card.id {
                    RoundedRectangle(cornerRadius: 16, style: .continuous).fill(.clear).matchedGeometryEffect(id: card.id, in: namespace)
                }
            }
            .opacity(highlighted == nil || highlighted!.contains(card.id) ? 1 : 0.3)
            .contentShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
            .onTapGesture { select(selected == card.id ? nil : card.id) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(LatticeText.cardLabel(card, producer: producer, oldest: oldest))
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { select(card.id) }
            .accessibilityIdentifier(identifier)
            .id(card.id)
            .position(x: frame.midX, y: frame.midY)
            .transition(.scale(scale: 0.92).combined(with: .opacity))
    }

    private struct ChipPlacement {
        let id: String
        let maker: LatticePerson?
        let waiting: String?
        let text: String
        let blocked: Bool
        let frame: CGRect
        func involves(_ focus: String?) -> Bool { focus != nil && (maker?.botId == focus || waiting == focus) }
    }

    /// 終わりを待たれている札ごとに1枚「前工程：◯◯」。ブロックの辺があればそちらに付けて赤くする。
    private func chipPlacements(_ snapshot: LatticeChartSnapshot, _ layout: LatticeLayout, lookup: (String?) -> LatticePerson?,
                                cards: [String: LatticeCard]) -> [ChipPlacement] {
        var boxes = Array(layout.frames.values)
        var placed: [ChipPlacement] = []
        let bounds = CGRect(x: layout.left - 4, y: LatticeLayout.top, width: layout.size.width, height: layout.size.height)
        let waiting = Dictionary(grouping: snapshot.edgeList.filter(\.waiting), by: \.to)
        for to in layout.order {
            guard let edges = waiting[to], let target = layout.frames[to] else { continue }
            let edge = edges.first { cards[$0.from]?.status == .blocked } ?? edges[0]
            guard let from = layout.frames[edge.from] else { continue }
            let maker = lookup(cards[edge.from]?.owner)
            let text = LatticeText.chipText(maker: maker)
            let size = CGSize(width: CGFloat(text.count) * 12.5 + 46, height: 26)
            guard let frame = LatticeChipPlacement.place(LatticeCurve(from: from, to: target), size: size, avoiding: boxes, within: bounds) else { continue }
            boxes.append(frame)
            placed.append(ChipPlacement(id: edge.id, maker: maker, waiting: cards[to]?.owner, text: text,
                                        blocked: cards[edge.from]?.status == .blocked, frame: frame))
        }
        return placed
    }

    // MARK: Compact (iPhone)

    private func compactBody(_ snapshot: LatticeChartSnapshot, _ layout: LatticeLayout, now: Date) -> some View {
        let counts = LatticeCounts(snapshot)
        let rows = LatticeConnectionRow.rows(snapshot, now: now)
        let lookup = LatticePerson.lookup(snapshot)
        let header = HStack(spacing: 10) {
            switcher
            Spacer(minLength: 0)
            allChartsButton
            settingsButton
        }
        return Group {
        if center == .diagram, snapshot.hasDiagrams, snapshot.state != "unavailable" {
            // 図面 pans and zooms by itself, so the page does not scroll around it.
            VStack(alignment: .leading, spacing: 10) {
                header.padding(.horizontal, 16)
                centerPicker.padding(.horizontal, 16)
                diagramView(snapshot)
            }
            .padding(.top, 8)
            // A container, so the screen's identifier does not replace those of its buttons.
            .accessibilityElement(children: .contain)
        } else {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    header
                    notices(snapshot)
                    banner(snapshot)
                    if snapshot.state == "unavailable" {
                        unavailable().frame(minHeight: 420)
                    } else {
                        Group {
                            HStack(spacing: 0) {
                                LatticeRing(done: counts.done, total: counts.total, size: 50, line: 4.5)
                                    .padding(.trailing, 18)
                                LatticeCounters(counts: counts, compact: true)
                            }
                            .padding(16)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(LatticePalette.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                            .shadow(color: .black.opacity(0.05), radius: 10, y: 4)
                            compactConnections(rows, proxy: proxy)
                            compactTasks(snapshot, layout, lookup: lookup, now: now)
                        }
                        .opacity(dims(snapshot) ? 0.55 : 1).saturation(dims(snapshot) ? 0.55 : 1)
                    }
                }
                .padding(.horizontal, 16).padding(.top, 8).padding(.bottom, 24)
                .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.45, dampingFraction: 0.82), value: snapshot)
            }
            // Back from 図面 to a card's 詳細: the list shows that card again.
            .onAppear { if let selected { proxy.scrollTo(selected, anchor: UnitPoint(x: 0.5, y: 0.2)) } }
            .onChange(of: scrollTarget) { _, target in
                guard let target else { return }
                withAnimation(.spring(response: 0.5, dampingFraction: 0.85)) { proxy.scrollTo(target, anchor: .center) }
                scrollTarget = nil
            }
        }
        }
        }
        .sheet(item: Binding(get: { selected.map(LatticeSelection.init) }, set: { selected = $0?.id })) { selection in
            LatticeDetailHost(detail: LatticeDetail(snapshot.merged(model.history), cardId: selection.id, now: now)) { detail in
                GeometryReader { area in
                    LatticeDetailPanel(detail: detail, compact: true, height: area.size.height, close: { selected = nil },
                                       open: { id in selected = id; scrollTarget = id }, openExternal: { project, card in selected = nil; openCard(project, card) },
                                       chat: { id in selected = nil; chat(id) },
                                       loadDecision: loadDecision, showDiagram: diagramAction(detail))
                        .id(selection.id)
                }
                .presentationDetents([.height(160), .medium, .large], selection: $detent)
                .presentationBackgroundInteraction(.enabled(upThrough: .medium))
                .presentationBackground(.regularMaterial)
                .presentationCornerRadius(28)
                .presentationDragIndicator(.visible)
            }
        }
    }

    private func compactConnections(_ rows: [LatticeConnectionRow], proxy: ScrollViewProxy) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            if sizeClass == .regular {
                // iPad in the iPhone flow: folded by default like the wide panel (Owner 2026-11-14); iPhone keeps it open.
                Button { toggleWaits() } label: { compactConnectionsHeader(rows).contentShape(Rectangle()) }
                    .buttonStyle(.plain)
                    .accessibilityLabel(waitsOpen ? "接続を閉じる、\(rows.count)件" : "接続を開く、\(rows.count)件")
            } else {
                compactConnectionsHeader(rows)
            }
            if sizeClass == .regular && !waitsOpen {
                EmptyView()
            } else if rows.isEmpty {
                Text(LatticeText.connectionsEmpty).font(.system(size: 13)).foregroundStyle(LatticePalette.muted)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(14)
                    .background(LatticePalette.surface, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 12) {
                        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                            LatticeConnectionRowView(row: row, compact: true, chat: { chat($0) }, go: { goTo($0) })
                                .containerRelativeFrame(.horizontal) { width, _ in width * 0.86 }
                                .accessibilityIdentifier("lattice-wait-row-\(index)")
                        }
                    }
                    .scrollTargetLayout()
                }
                .scrollTargetBehavior(.viewAligned)
                .scrollPosition(id: $page)
                .scrollClipDisabled()
                HStack(spacing: 5) {
                    ForEach(rows) { row in
                        Capsule().fill((page ?? rows.first?.id) == row.id ? BellTheme.violet : LatticePalette.line)
                            .frame(width: (page ?? rows.first?.id) == row.id ? 16 : 6, height: 6)
                    }
                }
                .frame(maxWidth: .infinity)
                .animation(.spring(response: 0.35, dampingFraction: 0.8), value: page)
                .accessibilityHidden(true)
            }
        }
    }

    private func compactConnectionsHeader(_ rows: [LatticeConnectionRow]) -> some View {
        HStack {
            Label(LatticeText.connectionsTitle, systemImage: "link").font(.system(size: 19, weight: .bold)).foregroundStyle(LatticePalette.ink)
            Spacer()
            Text("\(rows.count)件 · 古い順").font(.system(size: 12)).foregroundStyle(LatticePalette.muted)
            if sizeClass == .regular {
                Image(systemName: waitsOpen ? "chevron.up" : "chevron.down").font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(LatticePalette.muted)
            }
        }
    }

    private func compactTasks(_ snapshot: LatticeChartSnapshot, _ layout: LatticeLayout, lookup: @escaping (String?) -> LatticePerson?, now: Date) -> some View {
        let groups = grouping.groups(snapshot, layout: layout, lookup: lookup)
        return VStack(alignment: .leading, spacing: 12) {
            // The switch goes under the heading when both do not fit on one row (a narrow iPhone, a larger count).
            ViewThatFits(in: .horizontal) {
                HStack {
                    Text("工程").font(.system(size: 19, weight: .bold)).foregroundStyle(LatticePalette.ink)
                    Spacer(minLength: 12)
                    centerPicker
                }
                VStack(alignment: .leading, spacing: 8) {
                    Text("工程").font(.system(size: 19, weight: .bold)).foregroundStyle(LatticePalette.ink)
                    centerPicker
                }
            }
            if center == .lanes {
                Picker("並べ方", selection: $grouping) {
                    ForEach(LatticeGrouping.allCases, id: \.self) { Text($0.title).tag($0) }
                }
                .pickerStyle(.segmented).frame(width: 160).frame(maxWidth: .infinity, alignment: .trailing)
            }
            if snapshot.cardList.isEmpty && center != .history {
                Text(LatticeText.noCards).font(.system(size: 13)).foregroundStyle(LatticePalette.muted)
            }
            if center == .history {
                historyView(snapshot, now: now, namespace: nil)
            }
            if center == .tree {
                // 縦は画面全体が送るので、木は横だけ送る（a98：担当の顔の地図。顔を押すと札、札を押すと詳細）。
                LatticeIconMap(snapshot: snapshot, layout: LatticeLayout(LatticeStructure(snapshot), snapshot: snapshot, size: .icons),
                               lookup: lookup, focus: focus, peek: $peek, now: now, completedAt: model.completedAt,
                               reduceMotion: reduceMotion, animate: !reduceMotion && model.connection == .live,
                               open: { select($0) })
            }
            ForEach(center == .lanes ? groups : [], id: \.title) { group in
                VStack(alignment: .leading, spacing: 8) {
                    Text(group.title).font(.system(size: 12, weight: .semibold)).foregroundStyle(LatticePalette.muted).padding(.leading, 36)
                    ForEach(group.cards) { card in
                        LatticeRailRow(card: card, producer: lookup(card.owner), selected: selected == card.id, now: now,
                                       completedAt: model.completedAt[card.id], reduceMotion: reduceMotion,
                                       oldest: snapshot.oldest(card.id))
                            .onTapGesture { select(card.id) }
                            .accessibilityElement(children: .ignore)
                            .accessibilityLabel(LatticeText.cardLabel(card, producer: lookup(card.owner), oldest: snapshot.oldest(card.id)))
                            .accessibilityAddTraits(.isButton)
                            .accessibilityAction { select(card.id) }
                            .accessibilityIdentifier("lattice-card-\(card.id)")
                            .id(card.id)
                            .transition(.scale(scale: 0.92).combined(with: .opacity))
                    }
                }
                .background(alignment: .leading) {
                    Rectangle().fill(LatticePalette.line).frame(width: 1.5).padding(.leading, 13).padding(.top, 26).padding(.bottom, 14)
                }
            }
        }
    }
}

private struct LatticeReminderSettingsSheet: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @ObservedObject var chart: LatticeChartModel
    @StateObject private var model: LatticeRemindersModel
    let title: String
    let leave: () -> Void

    init(title: String, chart: LatticeChartModel, leave: @escaping () -> Void) {
        self.title = title
        self.chart = chart
        self.leave = leave
        _model = StateObject(wrappedValue: LatticeRemindersModel(projectId: chart.projectId))
    }

    private var signedIn: Bool {
        if case .ready = store.phase { return true }
        return false
    }

    var body: some View {
        let request = model.request
        NavigationStack {
            Form {
                Section {
                    Toggle("1分ごとの催促", isOn: Binding(get: { model.enabled ?? false }, set: model.setEnabled))
                        .toggleStyle(.switch)
                        .disabled(model.phase != .ready || !signedIn)
                        .accessibilityValue(model.enabled.map { $0 ? "オン" : "オフ" } ?? "未確認")
                    status
                } header: {
                    Text(title).textCase(nil)
                } footer: {
                    Text("着手できる工程や作業中の工程があるとき、手が空いている担当に知らせます。")
                }
            }
            .navigationTitle("工程表の設定")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("閉じる") { dismiss() } }
            }
        }
        .task(id: request) {
            guard signedIn else { return }
            await model.run(request, api: store.api, requireLogin: store.requireLogin(for:))
        }
        .onChange(of: chart.connection) { _, connection in
            if connection == .live, signedIn { model.reread() }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active, signedIn { model.reread() }
        }
        .onChange(of: signedIn) { _, ready in
            if ready { model.reread() }
            else if model.phase != .signIn { dismiss() }
        }
    }

    @ViewBuilder private var status: some View {
        if model.saveFailed { Text("設定を保存できませんでした。").foregroundStyle(BellTheme.danger) }
        switch model.phase {
        case .loading:
            ProgressView("設定を読み込んでいます。")
        case .saving:
            ProgressView("設定を保存しています。")
        case .retry(let reason):
            Text(reason).foregroundStyle(BellTheme.muted)
            Button("読み直す", action: model.reread)
        case .unsupported:
            Text("このサーバーでは催促の設定を変更できません。").foregroundStyle(BellTheme.muted)
        case .notFound:
            Text(LatticeText.notFound)
            Button("一覧へ戻る") { dismiss(); leave() }
        case .signIn:
            Text(LatticeText.login)
        case .refused(let reason):
            Text(reason).foregroundStyle(BellTheme.muted)
            Button("読み直す", action: model.reread)
        case .ready:
            EmptyView()
        }
    }
}

/// 設定 > 通知：the default that charts without their own 催促 switch follow.
struct LatticeReminderDefaultCard: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var model = LatticeRemindersModel()

    private var signedIn: Bool {
        if case .ready = store.phase { return true }
        return false
    }

    var body: some View {
        let request = model.request
        VStack(alignment: .leading, spacing: 10) {
            Toggle("工程表の催促（既定）", isOn: Binding(get: { model.enabled ?? false }, set: model.setEnabled))
                .toggleStyle(.switch)
                .disabled(model.phase != .ready)
                .accessibilityValue(model.enabled.map { $0 ? "オン" : "オフ" } ?? "未確認")
                .accessibilityIdentifier("lattice-reminders-default")
            Text("個別に設定していない工程表は、この設定に従います。").font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
            if model.saveFailed { Text("設定を保存できませんでした。").foregroundStyle(BellTheme.danger) }
            switch model.phase {
            case .loading: ProgressView("設定を読み込んでいます。")
            case .saving: ProgressView("設定を保存しています。")
            case .retry(let reason), .refused(let reason):
                Text(reason).foregroundStyle(BellTheme.muted)
                Button("読み直す", action: model.reread)
            case .unsupported, .notFound: Text("このサーバーでは催促の既定を変更できません。").foregroundStyle(BellTheme.muted)
            case .signIn: Text(LatticeText.login)
            case .ready: EmptyView()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(20).bellCard()
        .task(id: request) { await model.run(request, api: store.api, requireLogin: store.requireLogin(for:)) }
        .onChange(of: scenePhase) { _, phase in if phase == .active { model.reread() } }
        .onChange(of: signedIn) { _, ready in if ready { model.reread() } }
    }
}

private struct LatticeSelection: Identifiable { let id: String }

#if DEBUG
/// 画面写真用：-bellbot-lattice-card <id> でその札の詳細を開いた状態で描く。
enum LatticeDebugOpen {
    static var card: String? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-bellbot-lattice-card"), arguments.indices.contains(index + 1) else { return nil }
        return arguments[index + 1]
    }
    /// -bellbot-lattice-view tree|lanes|history|diagram opens that center (screenshots and UI tests).
    static var center: LatticeCenter? {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-bellbot-lattice-view"), arguments.indices.contains(index + 1) else { return nil }
        return ["tree": .tree, "lanes": .lanes, "history": .history, "diagram": .diagram][arguments[index + 1]]
    }
}
#endif

/// iPhoneの工程の並べ方。
enum LatticeGrouping: String, CaseIterable {
    case depth = "段ごと", producer = "担当ごと"

    var title: String { self == .depth ? String(localized: "段ごと") : String(localized: "担当ごと") }

    struct Group { let title: String; let cards: [LatticeCard] }

    func groups(_ snapshot: LatticeChartSnapshot, layout: LatticeLayout, lookup: (String?) -> LatticePerson?) -> [Group] {
        let ordered = layout.order.compactMap { id in snapshot.cardList.first { $0.id == id } }
        switch self {
        case .depth:
            let depths = Set(ordered.map { max(0, $0.depth ?? 0) }).sorted()
            return depths.map { depth in Group(title: String(localized: "\(depth + 1)段目"), cards: ordered.filter { max(0, $0.depth ?? 0) == depth }) }
        case .producer:
            return layout.lanes.map { lane in
                Group(title: latticeName(lane.person), cards: ordered.filter { ($0.owner ?? "") == lane.id })
            }
        }
    }
}

// MARK: Card

/// 札。状態は記号・ことば・縁の形で示し、色だけに頼らない（note 05）。完了と取り下げは小さな札に畳む。
struct LatticeCardView: View {
    let card: LatticeCard
    let producer: LatticePerson?
    let selected: Bool
    let now: Date
    let completedAt: Date?
    let reduceMotion: Bool
    var oldest = LatticeOldest.none

    private var status: LatticeTaskState { card.status }
    private var accent: Color { LatticePalette.accent(producer) }
    private var tone: Color { LatticePalette.tone(status, accent: accent) }
    private var shape: RoundedRectangle { RoundedRectangle(cornerRadius: status.finished ? 14 : 16, style: .continuous) }

    var body: some View {
        Group { if status.finished { pill } else { full } }
            .background(tint, in: shape)
            .background(LatticePalette.surface.opacity(status.finished ? 0.7 : 1), in: shape)
            .overlay(outline)
            .overlay {
                if oldest != .none { shape.strokeBorder(LatticePalette.oldest, lineWidth: 4) }
            }
            .overlay(alignment: .topLeading) {
                // Never colour alone: the mark is hung on the top edge like the 接続 chip below.
                if oldest != .none {
                    let goal = oldest == .goal
                    Text(goal ? LatticeText.oldestGoal : LatticeText.oldestTree).font(.system(size: 11, weight: .bold)).lineLimit(1).fixedSize()
                        .foregroundStyle(goal ? Color.white : LatticePalette.oldest)
                        .padding(.horizontal, 8).padding(.vertical, 2)
                        .background(goal ? LatticePalette.oldest : LatticePalette.surface, in: Capsule())
                        .overlay(Capsule().stroke(LatticePalette.oldest, lineWidth: 1.5))
                        .offset(x: 10, y: -10)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                // 接続 is never a line: it is this chip (hung on the card's lower edge so the title and note keep their width) and the 接続 area (a161).
                if let chip = LatticeText.connectionChip(card) {
                    Label(chip, systemImage: "link").font(.system(size: 12, weight: .semibold)).lineLimit(1).fixedSize()
                        .foregroundStyle(LatticePalette.muted)
                        .padding(.horizontal, 7).padding(.vertical, 3)
                        .background(LatticePalette.surface, in: Capsule())
                        .overlay(Capsule().stroke(LatticePalette.line, lineWidth: 0.5))
                        .offset(x: -8, y: 9)
                        .accessibilityLabel(chip)
                }
            }
            .shadow(color: status == .ready ? accent.opacity(0.28) : .black.opacity(status.finished ? 0 : 0.05),
                    radius: status == .ready ? 10 : 6, y: status == .ready ? 0 : 3)
            .overlay {
                if selected {
                    RoundedRectangle(cornerRadius: 19, style: .continuous).stroke(BellTheme.violet, lineWidth: 2).padding(-3)
                }
            }
            .overlay(alignment: .topLeading) {
                if let completedAt, !reduceMotion, now.timeIntervalSince(completedAt) < 1.5 {
                    LatticeBloom(color: BellTheme.mint).frame(width: 60, height: 60).offset(x: -18, y: -18)
                }
            }
            .saturation(status.finished ? 0.35 : 1)
    }

    private var full: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
                LatticeGlyph(status: status, completedAt: completedAt, reduceMotion: reduceMotion)
                    .font(.system(size: 11, weight: .semibold))
                Text(status == .inProgress ? "\(status.badge) · \(LatticeTime.since(card.startedAt, now: now))" : status.badge)
                    .font(.system(size: 11, weight: .semibold)).lineLimit(1)
                    .foregroundStyle(LatticePalette.textTone(status, accent: accent))
                Spacer(minLength: 2)
                LatticeWorkingFace(person: producer, size: 22, working: status == .inProgress, reduceMotion: reduceMotion)
            }
            .foregroundStyle(tone)
            Text(card.title).font(.system(size: 14, weight: .semibold)).foregroundStyle(LatticePalette.ink)
                .lineLimit(2).truncationMode(.tail)
            Spacer(minLength: 0)
            Text(LatticeText.cardNote(card, owner: producer)).font(.system(size: 11)).lineLimit(1)
                .layoutPriority(1)
                .foregroundStyle(status == .blocked ? LatticePalette.redText : LatticePalette.muted)
        }
        .padding(11)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var pill: some View {
        HStack(spacing: 7) {
            LatticeGlyph(status: status, completedAt: completedAt, reduceMotion: reduceMotion)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(status == .done ? BellTheme.mint : LatticePalette.muted)
            Text(card.title).font(.system(size: 11.5, weight: .medium)).foregroundStyle(LatticePalette.muted)
                .strikethrough(status == .retired).lineLimit(2)
            Spacer(minLength: 2)
            LatticeAvatar(person: producer, size: 18).opacity(0.8)
        }
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private var tint: Color {
        switch status {
        case .inProgress: accent.opacity(0.10)
        case .blocked: LatticePalette.red.opacity(0.09)
        default: .clear
        }
    }

    @ViewBuilder private var outline: some View {
        switch status {
        case .pending:
            shape.strokeBorder(LatticePalette.muted.opacity(0.45), style: StrokeStyle(lineWidth: 1.2, dash: [4, 3]))
        case .ready:
            shape.strokeBorder(accent.opacity(0.85), lineWidth: 1.5)
        case .inProgress:
            shape.strokeBorder(accent.opacity(0.45), lineWidth: 1)
        case .blocked:
            shape.strokeBorder(LatticePalette.red.opacity(0.6), lineWidth: 1.2)
        case .done, .retired:
            shape.strokeBorder(LatticePalette.line, lineWidth: 0.8)
        }
    }
}

/// iPhoneの縦の流れの1行：左の節（状態の記号）と札。
struct LatticeRailRow: View {
    let card: LatticeCard
    let producer: LatticePerson?
    let selected: Bool
    let now: Date
    let completedAt: Date?
    let reduceMotion: Bool
    var oldest = LatticeOldest.none

    private var status: LatticeTaskState { card.status }
    private var accent: Color { LatticePalette.accent(producer) }
    private var tone: Color { LatticePalette.tone(status, accent: accent) }

    var body: some View {
        HStack(spacing: 10) {
            LatticeGlyph(status: status, completedAt: completedAt, reduceMotion: reduceMotion)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(status == .done ? BellTheme.mint : tone)
                .frame(width: 27, height: 27)
                .background(LatticePalette.canvas, in: Circle())
                .overlay(Circle().stroke(status == .done ? BellTheme.mint.opacity(0.6) : tone.opacity(0.6), lineWidth: 1.2))
            HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    if oldest != .none {
                        Text(oldest == .goal ? LatticeText.oldestGoal : LatticeText.oldestTree).font(.system(size: 11, weight: .bold)).foregroundStyle(LatticePalette.oldest)
                    }
                    Text(card.title).font(.system(size: 14.5, weight: status.finished ? .regular : .semibold))
                        .foregroundStyle(status.finished ? LatticePalette.muted : LatticePalette.ink)
                        .strikethrough(status == .retired)
                    if let line = detailLine {
                        Text(line).font(.system(size: 11.5)).foregroundStyle(status == .blocked ? LatticePalette.redText : LatticePalette.muted).lineLimit(2)
                    }
                }
                Spacer(minLength: 4)
                LatticeWorkingFace(person: producer, size: 26, working: status == .inProgress, reduceMotion: reduceMotion)
            }
            .padding(.horizontal, 12).padding(.vertical, status.finished ? 9 : 12)
            .background(background, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(border, style: borderStyle))
            .overlay {
                if oldest != .none { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(LatticePalette.oldest, lineWidth: 4) }
            }
            .overlay {
                if selected { RoundedRectangle(cornerRadius: 17, style: .continuous).stroke(BellTheme.violet, lineWidth: 2).padding(-3) }
            }
        }
    }

    private var detailLine: String? {
        switch status {
        case .inProgress: "\(status.badge) · \(LatticeTime.since(card.startedAt, now: now))\(note)"
        case .blocked: "\(status.badge) · \(card.blockedReason ?? "")"
        case .ready: "\(status.badge)\(note)"
        case .pending: "\(status.badge)\(note)"
        default: nil
        }
    }

    private var note: String { (card.doneCondition ?? "").isEmpty ? "" : " · \(card.doneCondition!)" }
    private var background: Color {
        switch status {
        case .inProgress: accent.opacity(0.10)
        case .blocked: LatticePalette.red.opacity(0.09)
        default: LatticePalette.surface.opacity(status.finished ? 0.7 : 1)
        }
    }
    private var border: Color {
        switch status {
        case .ready: accent.opacity(0.8)
        case .inProgress: accent.opacity(0.4)
        case .blocked: LatticePalette.red.opacity(0.55)
        case .pending: LatticePalette.muted.opacity(0.45)
        default: LatticePalette.line
        }
    }
    private var borderStyle: StrokeStyle {
        status == .pending ? StrokeStyle(lineWidth: 1.2, dash: [4, 3]) : StrokeStyle(lineWidth: status == .ready ? 1.5 : 1)
    }
}

/// 状態の記号。ブロックは脈打ち、完了は一度跳ねる（Reduce Motionでは動かない）。
struct LatticeGlyph: View {
    let status: LatticeTaskState
    let completedAt: Date?
    let reduceMotion: Bool

    var body: some View {
        Image(systemName: status.symbol)
            .symbolEffect(.bounce, value: reduceMotion ? nil : completedAt)
            .breathing(status == .blocked && !reduceMotion, low: 0.35, duration: 0.9)
            .accessibilityHidden(true)
    }
}

/// 担当の顔。作業中は8秒で一回りする弧（30%の長さ、丸い端）が回る。
struct LatticeWorkingFace: View {
    let person: LatticePerson?
    let size: CGFloat
    let working: Bool
    let reduceMotion: Bool

    var body: some View {
        LatticeAvatar(person: person, size: size)
            .overlay {
                if working { LatticeWorkingArc(color: LatticePalette.accent(person), diameter: size + 7, line: 2, reduceMotion: reduceMotion) }
            }
    }
}

struct LatticeWorkingArc: View {
    let color: Color
    let diameter: CGFloat
    let line: CGFloat
    let reduceMotion: Bool

    var body: some View {
        Group {
            if reduceMotion {
                Circle().trim(from: 0, to: 0.3).stroke(color, style: StrokeStyle(lineWidth: line, lineCap: .round))
            } else {
                LatticeSpinningArc(color: color, diameter: diameter, line: line)
            }
        }
        .frame(width: diameter, height: diameter)
        .allowsHitTesting(false)
    }
}

/// One turn per 8 s, run by Core Animation so the app draws nothing while it turns.
private struct LatticeSpinningArc: UIViewRepresentable {
    let color: Color
    let diameter: CGFloat
    let line: CGFloat

    func makeUIView(context: Context) -> ArcView { ArcView() }
    func updateUIView(_ view: ArcView, context: Context) { view.update(color: UIColor(color), diameter: diameter, line: line) }

    final class ArcView: UIView {
        private let arc = CAShapeLayer()

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            clipsToBounds = false
            arc.fillColor = nil
            arc.lineCap = .round
            layer.addSublayer(arc)
            let spin = CABasicAnimation(keyPath: "transform.rotation.z")
            spin.fromValue = 0
            spin.toValue = 2 * Double.pi
            spin.duration = 8
            spin.repeatCount = .infinity
            spin.timeOffset = Date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 8)
            spin.isRemovedOnCompletion = false
            arc.add(spin, forKey: "spin")
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        func update(color: UIColor, diameter: CGFloat, line: CGFloat) {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            defer { CATransaction.commit() }
            let center = CGPoint(x: diameter / 2, y: diameter / 2)
            arc.bounds = CGRect(x: 0, y: 0, width: diameter, height: diameter)
            arc.position = center
            arc.path = UIBezierPath(arcCenter: center, radius: diameter / 2, startAngle: 0, endAngle: 0.6 * .pi, clockwise: true).cgPath
            arc.strokeColor = color.resolvedColor(with: traitCollection).cgColor
            arc.lineWidth = line
        }
    }
}

/// 完了の花：5枚の花びらが700msで開いて消える（scale 0.2 → 1.1、opacity 0.85 → 0）。
struct LatticeBloom: View {
    let color: Color
    @State private var open = false

    var body: some View {
        ZStack {
            ForEach(0..<5, id: \.self) { index in
                Ellipse().fill(color.opacity(0.55)).frame(width: 12, height: 22).offset(y: -15)
                    .rotationEffect(.degrees(Double(index) * 72))
            }
        }
        .scaleEffect(open ? 1.1 : 0.2)
        .opacity(open ? 0 : 0.85)
        .onAppear { withAnimation(.easeOut(duration: 0.7)) { open = true } }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}

// MARK: Edges

/// 線の層。前工程を待つ辺は作る側の色から待つ側の色への3ptの帯で、粒が待つ側へ流れる。満たされた辺は細く淡い。
struct LatticeEdgesLayer: View {
    let snapshot: LatticeChartSnapshot
    let layout: LatticeLayout
    let lookup: (String?) -> LatticePerson?
    let highlighted: Set<String>?
    var oldest: Set<String> = []
    let animate: Bool

    var body: some View {
        // The edges are drawn when the chart changes; the particles move in Core Animation (lattice-chart.md).
        ZStack(alignment: .topLeading) {
            ForEach(LatticeTile.covering(layout.size)) { tile in
                Canvas { context, _ in
                    context.translateBy(x: -tile.rect.minX, y: -tile.rect.minY)
                    draw(&context, in: tile.rect)
                }
                .frame(width: tile.rect.width, height: tile.rect.height)
                .offset(x: tile.rect.minX, y: tile.rect.minY)
                .transition(.identity)
            }
        }
        .frame(width: layout.size.width, height: layout.size.height, alignment: .topLeading)
        .transaction { $0.animation = nil }
        .overlay { LatticeParticles(particles: animate ? particles() : []) }
    }

    private var cards: [String: LatticeCard] { Dictionary(snapshot.cardList.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first }) }

    private func particles() -> [LatticeParticles.Particle] {
        let cards = cards
        return snapshot.edgeList.compactMap { edge in
            guard edge.waiting, let from = layout.frames[edge.from], let to = layout.frames[edge.to] else { return nil }
            let lit = highlighted == nil || highlighted!.contains(edge.from) || highlighted!.contains(edge.to)
            let blocked = cards[edge.from]?.status == .blocked
            let color = blocked ? LatticePalette.red : LatticePalette.accent(lookup(cards[edge.from]?.owner))
            return LatticeParticles.Particle(id: edge.id, path: LatticeCurve(from: from, to: to).path, color: color, slow: blocked, fade: lit ? 1.0 : 0.18)
        }
    }

    private func draw(_ context: inout GraphicsContext, in tile: CGRect) {
        let cards = cards
        // 満たされた辺を先に、前工程を待つ辺を上に描く。
        for edge in snapshot.edgeList.sorted(by: { !$0.waiting && $1.waiting }) {
            guard let from = layout.frames[edge.from], let to = layout.frames[edge.to] else { continue }
            let curve = LatticeCurve(from: from, to: to)
            guard curve.box.intersects(tile) else { continue }
            let lit = highlighted == nil || highlighted!.contains(edge.from) || highlighted!.contains(edge.to)
            let fade = lit ? 1.0 : 0.18
            let onBranch = oldest.contains(edge.from) && oldest.contains(edge.to)
            guard edge.waiting else {
                if onBranch { context.stroke(curve.path, with: .color(LatticePalette.oldest.opacity(0.6 * fade)), lineWidth: 2.5) }
                else { context.stroke(curve.path, with: .color(LatticePalette.muted.opacity(0.35 * fade)), lineWidth: 1.3) }
                continue
            }
            let blocked = cards[edge.from]?.status == .blocked
            let producer = blocked ? LatticePalette.red : LatticePalette.accent(lookup(cards[edge.from]?.owner))
            let waiter = blocked ? LatticePalette.red.opacity(0.75) : LatticePalette.accent(lookup(cards[edge.to]?.owner))
            let gradient = onBranch ? Gradient(colors: [LatticePalette.oldest.opacity(fade), LatticePalette.oldest.opacity(fade)])
                : Gradient(colors: [producer.opacity(0.85 * fade), waiter.opacity(0.85 * fade)])
            context.stroke(curve.path, with: .linearGradient(gradient, startPoint: curve.p0, endPoint: curve.p3),
                           style: StrokeStyle(lineWidth: onBranch ? 4.5 : 3, lineCap: .round))
            // 待つ側の札へ入る小さな矢じり。
            var head = Path()
            head.move(to: CGPoint(x: curve.p3.x - 1, y: curve.p3.y))
            head.addLine(to: CGPoint(x: curve.p3.x - 8, y: curve.p3.y - 4.5))
            head.addLine(to: CGPoint(x: curve.p3.x - 8, y: curve.p3.y + 4.5))
            head.closeSubpath()
            context.fill(head, with: .color(onBranch ? LatticePalette.oldest.opacity(fade) : waiter.opacity(fade)))
        }
    }
}

/// The particles of the waiting edges: one per `LatticeFlow.spawn`, `travel` along the curve, repeated by the render server.
struct LatticeParticles: UIViewRepresentable {
    struct Particle: Equatable { let id: String; let path: Path; let color: Color; let slow: Bool; let fade: Double }
    let particles: [Particle]

    func makeUIView(context: Context) -> LayerView {
        let view = LayerView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ view: LayerView, context: Context) { view.update(particles) }

    final class LayerView: UIView {
        private var layers: [String: (particle: Particle, layer: CALayer)] = [:]

        /// Only a changed edge is rebuilt, so a redraw of the chart does not restart the others.
        func update(_ particles: [Particle]) {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            defer { CATransaction.commit() }
            let keep = Set(particles.map(\.id))
            for (id, entry) in layers where !keep.contains(id) { entry.layer.removeFromSuperlayer(); layers[id] = nil }
            for particle in particles where layers[particle.id]?.particle != particle {
                layers[particle.id]?.layer.removeFromSuperlayer()
                let made = make(particle)
                layer.addSublayer(made)
                layers[particle.id] = (particle, made)
            }
        }

        private func make(_ particle: Particle) -> CALayer {
            let slow = particle.slow ? 2.0 : 1.0
            let spawn = LatticeFlow.spawn * slow, travel = LatticeFlow.travel * slow
            let count = Int((travel / spawn).rounded(.up))
            let cycle = spawn * Double(count)

            let dot = CALayer()
            let color = UIColor(particle.color).resolvedColor(with: traitCollection)
            for (size, fill) in [(12.0, color.withAlphaComponent(0.22 * particle.fade)), (6.0, color.withAlphaComponent(particle.fade)),
                                 (2.4, UIColor.white.withAlphaComponent(0.8 * particle.fade))] {
                let circle = CALayer()
                circle.frame = CGRect(x: -size / 2, y: -size / 2, width: size, height: size)
                circle.cornerRadius = size / 2
                circle.backgroundColor = fill.cgColor
                dot.addSublayer(circle)
            }
            dot.opacity = 0

            let move = CAKeyframeAnimation(keyPath: "position")
            move.path = particle.path.cgPath
            move.duration = travel
            let fade = CAKeyframeAnimation(keyPath: "opacity")
            fade.values = [0, 1, 1, 0]
            fade.keyTimes = [0, 0.07, 0.77, 1]
            fade.duration = travel
            let group = CAAnimationGroup()
            group.animations = [move, fade]
            group.duration = cycle
            group.repeatCount = .infinity
            group.beginTime = CACurrentMediaTime() - cycle
            group.isRemovedOnCompletion = false
            dot.add(group, forKey: "flow")

            let replicator = CAReplicatorLayer()
            replicator.instanceCount = count
            replicator.instanceDelay = spawn
            replicator.addSublayer(dot)
            return replicator
        }
    }
}

/// 前工程の辺の札「前工程：◯◯」。ブロックの辺では赤。
struct LatticeEdgeChip: View {
    let person: LatticePerson?
    let text: String
    let blocked: Bool

    var body: some View {
        HStack(spacing: 5) {
            LatticeAvatar(person: person, size: 16)
            Text(text).font(.system(size: 11.5, weight: .semibold)).lineLimit(1).fixedSize()
        }
        .foregroundStyle(blocked ? LatticePalette.redText : LatticePalette.ink)
        .padding(.horizontal, 8)
        .frame(maxHeight: .infinity)
        .background(.regularMaterial, in: Capsule())
        .overlay(Capsule().stroke(blocked ? LatticePalette.red.opacity(0.5) : LatticePalette.line.opacity(0.8), lineWidth: blocked ? 1 : 0.5))
        .shadow(color: .black.opacity(0.06), radius: 4, y: 2)
    }
}

// MARK: Lanes and rail

struct LatticeLaneLabel: View {
    let person: LatticePerson?
    let coordinator: Bool

    var body: some View {
        VStack(spacing: 6) {
            LatticeAvatar(person: person, size: 34)
            HStack(spacing: 3) {
                if coordinator { Image(systemName: "crown.fill").font(.system(size: 9)).foregroundStyle(LatticePalette.amber) }
                Text(latticeName(person)).font(.system(size: 12, weight: .medium)).foregroundStyle(LatticePalette.ink.opacity(0.85))
                    .lineLimit(2).multilineTextAlignment(.center)
            }
        }
        .padding(.horizontal, 6)
        .accessibilityElement(children: .combine)
    }
}

/// 左のレール：担当ごとの顔と状態の輪。作業中は回る弧、ブロックは赤い印、接続は鎖の印と数（開いた接続のある札の数）、着手可はやわらかく息づく輪。
struct LatticeRail: View {
    struct Item: Identifiable {
        let person: LatticePerson
        let working: Bool
        let blocked: Bool
        let ready: Bool
        let connections: Int
        var id: String { person.botId }
    }

    let items: [Item]
    @Binding var focus: String?
    let reduceMotion: Bool

    var body: some View {
        ScrollView(showsIndicators: false) {
            VStack(spacing: 18) {
                ForEach(items) { item in
                    Button {
                        withAnimation(.spring(response: 0.35, dampingFraction: 0.8)) { focus = focus == item.id ? nil : item.id }
                    } label: { face(item) }
                    .buttonStyle(LatticePressStyle())
                    .accessibilityLabel("\(item.person.name)\(item.working ? "、作業中" : "")\(item.blocked ? "、ブロックあり" : "")\(item.connections > 0 ? "、接続 \(item.connections)" : "")")
                    .accessibilityAddTraits(focus == item.id ? .isSelected : [])
                }
            }
            .padding(.vertical, 18)
            .frame(maxWidth: .infinity)
        }
    }

    private func face(_ item: Item) -> some View {
        let accent = LatticePalette.accent(item.person)
        return LatticeAvatar(person: item.person, size: 42)
            .background {
                if item.ready && !item.working {
                    Circle().stroke(accent.opacity(0.35), lineWidth: 4).blur(radius: 1.5).frame(width: 54, height: 54)
                        .breathing(!reduceMotion, low: 0.35, duration: 1.6)
                }
            }
            .overlay {
                if item.working { LatticeWorkingArc(color: accent, diameter: 54, line: 2.6, reduceMotion: reduceMotion) }
                if focus == item.id { Circle().stroke(BellTheme.violet, lineWidth: 2.5).frame(width: 58, height: 58) }
            }
            .overlay(alignment: .topTrailing) {
                if item.blocked {
                    Image(systemName: "exclamationmark").font(.system(size: 9, weight: .heavy)).foregroundStyle(.white)
                        .frame(width: 17, height: 17).background(LatticePalette.red, in: Circle())
                        .overlay(Circle().stroke(LatticePalette.surface, lineWidth: 2))
                        .offset(x: 6, y: -6)
                }
            }
            .overlay(alignment: .bottomTrailing) {
                if item.connections > 0 {
                    HStack(spacing: 1) {
                        Image(systemName: "link").font(.system(size: 8, weight: .bold))
                        Text("\(item.connections)").font(.system(size: 10, weight: .bold)).monospacedDigit()
                    }
                    .foregroundStyle(LatticePalette.muted)
                    .padding(.horizontal, 4).padding(.vertical, 1.5)
                    .background(LatticePalette.surface, in: Capsule())
                    .overlay(Capsule().stroke(LatticePalette.line, lineWidth: 0.5))
                    .offset(x: 8, y: 6)
                }
            }
            .frame(width: 60, height: 60)
            .opacity(focus == nil || focus == item.id ? 1 : 0.45)
    }
}

// MARK: Counters, legend, banner

struct LatticeCounters: View {
    let counts: LatticeCounts
    let compact: Bool

    var body: some View {
        if compact {
            HStack(spacing: 0) {
                cell(counts.working, String(localized: "作業中"), BellTheme.violet)
                cell(counts.connections, String(localized: "接続"), LatticePalette.muted)
                cell(counts.blocked, String(localized: "ブロック"), LatticePalette.red)
            }
        } else {
            HStack(spacing: 12) {
                inline(counts.working, String(localized: "作業中"), BellTheme.violet)
                inline(counts.connections, String(localized: "接続"), LatticePalette.muted)
                inline(counts.blocked, String(localized: "ブロック"), LatticePalette.red)
            }
        }
    }

    private func cell(_ value: Int, _ title: String, _ color: Color) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text("\(value)").font(.system(size: 22, weight: .bold, design: .rounded)).monospacedDigit()
                .foregroundStyle(title == String(localized: "ブロック") && value > 0 ? LatticePalette.redText : LatticePalette.ink)
                .contentTransition(.numericText())
            HStack(spacing: 4) {
                Circle().fill(color).frame(width: 6, height: 6)
                Text(title).font(.system(size: 11)).foregroundStyle(LatticePalette.muted)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
    }

    private func inline(_ value: Int, _ title: String, _ color: Color) -> some View {
        HStack(spacing: 5) {
            Circle().fill(color).frame(width: 6, height: 6)
            Text(title).font(.system(size: 13)).foregroundStyle(LatticePalette.muted)
            Text("\(value)").font(.system(size: 14, weight: .bold)).monospacedDigit().foregroundStyle(LatticePalette.ink)
                .contentTransition(.numericText())
        }
        .accessibilityElement(children: .combine)
    }
}

struct LatticeLegend: View {
    var body: some View {
        // Words never wrap inside (squeezed, each label broke one character per line, Owner 2026-11-14): one line, else two.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { states; Rectangle().fill(LatticePalette.line).frame(width: 1, height: 12); particles }
            VStack(alignment: .leading, spacing: 6) { HStack(spacing: 12) { states }; particles }
            VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 12) { states(LatticeTaskState.allCases.prefix(3)) }
                HStack(spacing: 12) { states(LatticeTaskState.allCases.dropFirst(3)) }
                particles
            }
        }
        .padding(.horizontal, 14).padding(.vertical, 8)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(LatticePalette.line.opacity(0.6), lineWidth: 0.5))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("状態のことば：未着手、着手可、作業中、ブロック、完了、取り下げ。線の粒は前工程の向き。")
    }

    private var states: some View { states(LatticeTaskState.allCases[...]) }

    private func states(_ list: ArraySlice<LatticeTaskState>) -> some View {
        ForEach(Array(list), id: \.self) { status in
            Label(status.badge, systemImage: status.symbol).font(.system(size: 11.5)).foregroundStyle(LatticePalette.ink.opacity(0.8))
                .fixedSize()
        }
    }

    private var particles: some View {
        Text("線の粒 = 前工程の向き").font(.system(size: 11)).foregroundStyle(LatticePalette.muted).fixedSize()
    }
}

/// 未検証・最後に確認できた状態の帯。図は消さず、何が起きているかと次に起きることを書く。
struct LatticeBannerView: View {
    let banner: LatticeBanner
    let talk: (() -> Void)?

    private var tone: Color { banner.tone == .amber ? LatticePalette.amber : Color(red: 0.42, green: 0.48, blue: 0.6) }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: banner.symbol).font(.system(size: 14, weight: .semibold)).foregroundStyle(tone)
            Text(banner.text).font(.system(size: 13)).foregroundStyle(LatticePalette.ink).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 6)
            if let talk {
                Button("統括と話す", action: talk).buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small)
                    .tint(banner.tone == .amber ? LatticePalette.amberText : tone)
            }
        }
        .padding(12)
        .background(tone.opacity(0.12), in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(tone.opacity(0.35), lineWidth: 1))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("lattice-banner")
    }
}

// MARK: 接続

/// 右の接続パネル：他条件に接続と優先接続だけ（線にはならない。前工程はここに出ない）。古い順。
struct LatticeConnectionPanel: View {
    let rows: [LatticeConnectionRow]
    let chat: (String) -> Void
    let go: (LatticeConnectionRow) -> Void
    let close: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label(LatticeText.connectionsTitle, systemImage: "link").font(.system(size: 18, weight: .bold)).foregroundStyle(LatticePalette.ink)
                Spacer()
                Text("\(rows.count)件").font(.system(size: 12, weight: .semibold)).foregroundStyle(BellTheme.violet)
                    .padding(.horizontal, 9).padding(.vertical, 3).background(BellTheme.violet.opacity(0.12), in: Capsule())
                Button(action: close) {
                    Image(systemName: "chevron.right.2").font(.system(size: 13, weight: .semibold)).foregroundStyle(LatticePalette.muted)
                        .frame(width: 30, height: 30).contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .help("接続を閉じる")
                .accessibilityLabel("接続を閉じる")
                .accessibilityIdentifier("lattice-waits-close")
            }
            Text(LatticeText.connectionsLead).font(.system(size: 12)).foregroundStyle(LatticePalette.muted)
                .padding(.bottom, 8)
            ScrollView(showsIndicators: false) {
                LazyVStack(spacing: 12) {
                    if rows.isEmpty {
                        Text(LatticeText.connectionsEmpty).font(.system(size: 13)).foregroundStyle(LatticePalette.muted).padding(.top, 20)
                    }
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                        LatticeConnectionRowView(row: row, compact: false, chat: chat, go: go)
                            .accessibilityIdentifier("lattice-wait-row-\(index)")
                    }
                }
                .padding(.bottom, 16)
            }
        }
        .padding(.horizontal, 16).padding(.top, 16)
        .background(LatticePalette.canvas)
    }
}

/// 閉じた接続：右端の細いつまみ（鎖の印と件数）。押すと開く。ブロックされている作り手に接続する行があれば件数を赤くする。
struct LatticeConnectionHandle: View {
    let count: Int
    let emphasized: Bool
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            VStack(spacing: 10) {
                Image(systemName: "chevron.left.2").font(.system(size: 12, weight: .semibold)).foregroundStyle(LatticePalette.muted)
                Image(systemName: "link").font(.system(size: 16, weight: .semibold)).foregroundStyle(LatticePalette.ink)
                Text("\(count)").font(.system(size: 13, weight: .bold)).monospacedDigit()
                    .foregroundStyle(emphasized ? LatticePalette.redText : BellTheme.violet)
                    .padding(.horizontal, 7).padding(.vertical, 2)
                    .background((emphasized ? LatticePalette.red : BellTheme.violet).opacity(0.12), in: Capsule())
                Spacer()
            }
            .padding(.top, 18)
            .frame(width: 44)
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(LatticePalette.canvas)
        .help("接続を開く")
        .accessibilityLabel("接続を開く、\(count)件")
        .accessibilityIdentifier("lattice-waits-open")
    }
}

/// 接続の1行（それだけで読める）：つながれている工程の題・担当の顔・接続の長さ、その担当、理由（書かれたまま1行）、
/// 条件の文。task は条件になっている他の工程表の工程（題・工程表・つくっている人と状態）、priority は伝えたBot。ブロックの作り手の行は強調する。
struct LatticeConnectionRowView: View {
    let row: LatticeConnectionRow
    let compact: Bool
    let chat: (String) -> Void
    let go: (LatticeConnectionRow) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(alignment: .top, spacing: 7) {
                    LatticeAvatar(person: row.owner, size: 20)
                    Text(row.title).font(.system(size: compact ? 16 : 14, weight: .bold)).foregroundStyle(LatticePalette.ink).lineLimit(2)
                    Spacer(minLength: 4)
                    Text("接続 \(row.length)").font(.system(size: 12, weight: .semibold)).monospacedDigit()
                        .foregroundStyle(row.emphasized ? LatticePalette.redText : LatticePalette.muted)
                }
                Text(row.ownerLine).font(.system(size: 12)).foregroundStyle(LatticePalette.muted).lineLimit(1).padding(.leading, 27)
                if !row.reason.isEmpty {
                    Text(row.reason).font(.system(size: 12)).foregroundStyle(LatticePalette.muted).lineLimit(1).padding(.leading, 27)
                }
            }
            switch row.kind {
            case .task: task
            case .schedule: Text(row.mark).font(.system(size: 12.5)).foregroundStyle(LatticePalette.ink)
            case .priority:
                HStack(spacing: 7) {
                    LatticeAvatar(person: row.agent, size: 18)
                    Text(row.mark).font(.system(size: 12.5)).foregroundStyle(LatticePalette.ink).fixedSize(horizontal: false, vertical: true)
                }
            }
            if row.kind != .schedule {
                HStack(spacing: 8) {
                    if !compact { Spacer(minLength: 0) }
                    if row.kind == .task {
                        Button { if let id = row.producer?.botId { chat(id) } } label: {
                            Label("会話を開く", systemImage: "bubble.left")
                        }
                        .buttonStyle(.bordered).tint(LatticePalette.ink)
                        .disabled(!row.canChat)
                        .accessibilityIdentifier("lattice-open-chat")
                    }
                    Button { go(row) } label: { Label("工程へ移動", systemImage: "scope") }
                        .buttonStyle(.borderedProminent).tint(row.emphasized ? LatticePalette.redFill : BellTheme.violet)
                        .accessibilityIdentifier("lattice-go-card")
                    if compact { Spacer(minLength: 0) }
                }
                .font(.system(size: 12.5, weight: .semibold))
                .buttonBorderShape(.capsule)
                .controlSize(.small)
            }
        }
        .padding(13)
        .background(row.emphasized ? LatticePalette.red.opacity(0.06) : Color.clear,
                    in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .background(LatticePalette.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous)
            .strokeBorder(row.emphasized ? LatticePalette.red.opacity(0.65) : LatticePalette.line.opacity(0.8), lineWidth: row.emphasized ? 1.5 : 0.5))
        .shadow(color: (row.emphasized ? LatticePalette.red : .black).opacity(row.emphasized ? 0.12 : 0.04), radius: 8, y: 3)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(row.accessibilityLabel)
    }

    /// The awaited task of another chart: its title, its chart, the one making it and its state.
    private var task: some View {
        let status = row.producerStatus ?? .pending
        return VStack(alignment: .leading, spacing: 5) {
            Text(row.mark).font(.system(size: 11)).foregroundStyle(LatticePalette.muted)
            HStack(spacing: 7) {
                Image(systemName: status.symbol).font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(row.producerStatus == nil ? LatticePalette.muted : LatticePalette.tone(status, accent: LatticePalette.accent(row.producer)))
                Text(row.awaitedTitle).font(.system(size: compact ? 15 : 13.5, weight: .semibold)).foregroundStyle(LatticePalette.ink).lineLimit(2)
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(LatticePalette.canvas.opacity(0.9), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            Text(row.chart).font(.system(size: 12)).foregroundStyle(LatticePalette.muted).lineLimit(1)
            HStack(spacing: 6) {
                Text("つくっている").font(.system(size: 11)).foregroundStyle(LatticePalette.muted)
                LatticeAvatar(person: row.producer, size: 18)
                Text(latticeName(row.producer)).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(LatticePalette.ink).lineLimit(1)
            }
            LatticeStatePill(status: status, text: row.stateText, accent: LatticePalette.accent(row.producer))
        }
    }
}

// MARK: Detail

/// Keeps the last drawn card: a card that leaves the snapshot (its tree finished) stays until the reader closes it.
struct LatticeDetailHost<Content: View>: View {
    let detail: LatticeDetail?
    @ViewBuilder let content: (LatticeDetail) -> Content
    @State private var last: LatticeDetail?

    var body: some View {
        Group { if let shown = detail ?? last { content(shown) } }
            .onChange(of: detail, initial: true) { _, next in if let next { last = next } }
    }
}

/// 詳細（screen-spec 「詳細: layout and order」）：動かない見出しと、縦だけに送る本体（いま／終了条件／設計メモ／前後の工程／記録）。
struct LatticeDetailPanel: View {
    let detail: LatticeDetail
    let compact: Bool
    /// The room the panel may take; the header keeps to half of it.
    let height: CGFloat
    let close: () -> Void
    let open: (String) -> Void
    /// A waiter or an awaited task of another chart: that chart at that card.
    let openExternal: (String, String) -> Void
    let chat: (String) -> Void
    let loadDecision: (LatticeCard) async -> LatticeDecision?
    /// nil = no 「図面で見る」 for this card.
    let showDiagram: (() -> Void)?
    @State private var shown = false
    @State private var decision: LatticeDecision?
    @State private var titleOpen = false
    @State private var linksOpen = false
    @State private var allPrevious = false
    @State private var allConnections = false
    @State private var bodyHeight: CGFloat = 0
    @State private var openTitleHeight: CGFloat = 0
    @EnvironmentObject private var store: AppStore

    private var status: LatticeTaskState { detail.card.status }
    /// The iPhone sheet at its 160 pt stop: badge and owner share a row and 会話を開く moves into the body.
    private var small: Bool { height < 240 }
    private var titleFont: UIFont { .systemFont(ofSize: compact ? 21 : 18, weight: .bold) }
    /// What the header may give the title: half the panel less the badge and owner rows.
    private var titleRoom: CGFloat { height / 2 - (small ? 52 : 118) }
    private var titleLines: Int { small ? 1 : max(1, min(3, Int(titleRoom / titleFont.lineHeight))) }
    private var chatBot: String? { detail.producer.flatMap { $0.known ? $0.botId : nil } }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            header.padding([.horizontal, .top], compact ? 20 : 18).padding(.bottom, 10)
            Divider()
            ScrollView(.vertical) {
                content
                    .padding(compact ? 20 : 18)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { bodyHeight = $0 }
            }
            // The wide panel follows its content and stops at the area; the sheet fills its own height.
            .frame(maxHeight: compact ? .infinity : bodyHeight)
            .accessibilityIdentifier("lattice-detail-body")
            .opacity(shown ? 1 : 0)
        }
        .onAppear { withAnimation(.easeIn(duration: 0.2).delay(compact ? 0 : 0.22)) { shown = true } }
        // Once per opened card, not per snapshot (screen-spec 詳細 of an Owner-lane card).
        .task(id: detail.card.id) {
            decision = nil
            let found = await loadDecision(detail.card)
            if !Task.isCancelled { decision = found }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("lattice-detail")
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                LatticeGlyph(status: status, completedAt: nil, reduceMotion: true)
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(LatticePalette.tone(status, accent: LatticePalette.accent(detail.producer)))
                Text(status.badge).font(.system(size: 12, weight: .semibold)).foregroundStyle(LatticePalette.muted)
                if small { owner }
                Spacer(minLength: 0)
                if !compact {
                    Button(action: close) {
                        Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(LatticePalette.muted)
                            .frame(width: 26, height: 26).background(LatticePalette.line.opacity(0.6), in: Circle())
                    }
                    .buttonStyle(.plain)
                    .keyboardShortcut(.cancelAction)
                    .accessibilityLabel("閉じる")
                    .accessibilitySortPriority(1)
                }
            }
            title
            if !small {
                HStack(spacing: 8) {
                    owner
                    Spacer(minLength: 4)
                    if let chatBot { chatButton(chatBot) }
                }
            }
        }
    }

    private var owner: some View {
        HStack(spacing: 5) {
            LatticeAvatar(person: detail.producer, size: 16)
            Text(latticeName(detail.producer)).font(.system(size: 12.5)).foregroundStyle(LatticePalette.muted).lineLimit(1)
        }
    }

    @ViewBuilder private var title: some View {
        let full = Text(detail.card.title).font(Font(titleFont)).foregroundStyle(LatticePalette.ink)
            .frame(maxWidth: .infinity, alignment: .leading)
        Group {
            if titleOpen {
                ScrollView(.vertical) {
                    full.fixedSize(horizontal: false, vertical: true)
                        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { openTitleHeight = $0 }
                }
                .frame(height: min(openTitleHeight, max(titleRoom, titleFont.lineHeight)))
            } else {
                full.lineLimit(titleLines)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { titleOpen.toggle() }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 14) {
            if small, let chatBot { chatButton(chatBot) }
            if let showDiagram {
                Button(action: showDiagram) { Label("図面で見る", systemImage: "point.3.connected.trianglepath.dotted") }
                    .buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small).tint(LatticePalette.ink)
                    .accessibilityIdentifier("lattice-detail-diagram")
            }
            now
            if let note = detail.card.storedNote {
                Label(note, systemImage: "archivebox").font(.system(size: 13)).foregroundStyle(LatticePalette.muted)
                    .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("lattice-detail-stored")
            }
            if let condition = detail.card.doneCondition, !condition.isEmpty {
                section(String(localized: "終了条件")) { LatticeClampedText(text: condition) }
            }
            if let memo = detail.card.designMemo, !memo.isEmpty {
                section(String(localized: "設計メモ")) { LatticeClampedText(text: memo) }
            }
            links
            if detail.startedText != nil || detail.finishedText != nil || (detail.isFinished && decision?.stateText != nil) {
                section(String(localized: "記録")) {
                    ForEach([detail.startedText, detail.finishedText].compactMap { $0 }, id: \.self) { line in
                        Label(line, systemImage: "clock").font(.system(size: 12)).foregroundStyle(LatticePalette.muted)
                    }
                    if detail.isFinished { decisionRow }
                }
            }
        }
    }

    /// いま: why the card is where it is and what happens next. The headline is that of the first part that applies.
    private var now: some View {
        let waiting = !detail.isFinished && (decision?.status == "pending" || decision?.status == "held")
        let headline: String = if status == .done { String(localized: "終わりました") }
            else if status == .retired { String(localized: "取り下げられました") }
            else if status == .blocked { String(localized: "ブロックされています") }
            else if waiting { String(localized: "決裁を待っています") }
            else if !detail.openPrevious.isEmpty { String(localized: "前の工程が終わるのを待っています") }
            else if !detail.connections.isEmpty { String(localized: "接続を待っています") }
            else { detail.nextStep ?? "" }
        return VStack(alignment: .leading, spacing: 8) {
            Text("いま").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(LatticePalette.muted)
            Text(headline).font(.system(size: 14.5, weight: .bold)).foregroundStyle(LatticePalette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("lattice-detail-now")
            if detail.isFinished {
                if let finished = detail.finishedText { Text(finished).font(.system(size: 12.5)).foregroundStyle(LatticePalette.muted) }
            } else {
                if status == .blocked, let reason = detail.card.blockedReason, !reason.isEmpty { LatticeClampedText(text: reason) }
                decisionRow
                folded(detail.openPrevious, all: $allPrevious) { linkRow($0) }
                folded(detail.connections, all: $allConnections) { connectionRow($0) }
                ForEach(detail.priorities) { row in
                    Text(row.mark).font(.system(size: 12)).foregroundStyle(LatticePalette.muted).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(LatticePalette.tone(status, accent: LatticePalette.accent(detail.producer)).opacity(0.09), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    @ViewBuilder private var decisionRow: some View {
        if let decision, let state = decision.stateText {
            VStack(alignment: .leading, spacing: 6) {
                Label { Text(verbatim: decision.title.isEmpty ? String(localized: "決裁（\(state)）") : String(localized: "\(decision.title)（\(state)）")).fixedSize(horizontal: false, vertical: true) } icon: {
                    Image(systemName: "checkmark.seal").foregroundStyle(LatticePalette.amber)
                }
                .font(.system(size: 13.5, weight: .medium)).foregroundStyle(LatticePalette.ink)
                Button { store.openApprovals(decision: decision.decisionId) } label: { Label("決裁を開く", systemImage: "tray") }
                    .font(.system(size: 13, weight: .semibold))
                    .accessibilityIdentifier("lattice-detail-open-decision")
            }
            .accessibilityIdentifier("lattice-detail-decision")
        }
    }

    /// The first 3 rows, then 「ほか N 件」 which unfolds the rest.
    @ViewBuilder private func folded<Item: Identifiable, Row: View>(_ items: [Item], all: Binding<Bool>, @ViewBuilder row: @escaping (Item) -> Row) -> some View {
        ForEach(all.wrappedValue ? items : Array(items.prefix(3))) { row($0) }
        if items.count > 3 && !all.wrappedValue {
            Button("ほか \(items.count - 3) 件") { all.wrappedValue = true }.font(.system(size: 13, weight: .semibold))
        }
    }

    private func connectionRow(_ row: LatticeConnectionRow) -> some View {
        Button { if let target = row.external { openExternal(target.projectId, target.cardId) } } label: {
            VStack(alignment: .leading, spacing: 3) {
                Text(row.mark).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(LatticePalette.ink)
                if row.kind == .task {
                    Text(String(localized: "「\(row.awaitedTitle)」（\(row.chart)）、\(row.stateText)")).font(.system(size: 12)).foregroundStyle(LatticePalette.muted)
                }
                if !row.reason.isEmpty { Text(verbatim: row.reason).font(.system(size: 11.5)).foregroundStyle(LatticePalette.muted).lineLimit(2) }
            }
            .multilineTextAlignment(.leading)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(LatticePalette.surface.opacity(0.85), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(LatticePressStyle())
    }

    @ViewBuilder private var links: some View {
        let next = detail.next.count + detail.waiters.count
        if !detail.previous.isEmpty || next > 0 {
            DisclosureGroup(isExpanded: $linksOpen) {
                VStack(alignment: .leading, spacing: 10) {
                    if !detail.previous.isEmpty {
                        section(String(localized: "前の工程 · \(detail.previous.count)")) {
                            ForEach(detail.previous) { link in linkRow(link) }
                        }
                    }
                    if next > 0 {
                        section(String(localized: "次の工程 · \(next)")) {
                            if !detail.next.isEmpty {
                                LatticeFlowLayout(spacing: 6) {
                                    ForEach(detail.next) { link in linkChip(link) }
                                }
                            }
                            if !detail.waiters.isEmpty {
                                VStack(spacing: 6) { ForEach(detail.waiters) { waiter in waiterRow(waiter) } }
                                    .accessibilityIdentifier("lattice-detail-waiters")
                            }
                        }
                    }
                }
                .padding(.top, 8)
            } label: {
                Text("前の工程 \(detail.previous.count) ・ 次の工程 \(next)").font(.system(size: 13, weight: .semibold)).foregroundStyle(LatticePalette.ink)
            }
            .tint(LatticePalette.muted)
            .accessibilityIdentifier("lattice-detail-links")
        }
    }

    private func chatButton(_ botId: String) -> some View {
        Button { chat(botId) } label: { Label("会話を開く", systemImage: "bubble.left") }
            .buttonStyle(.bordered).buttonBorderShape(.capsule).controlSize(.small).tint(LatticePalette.ink)
            .accessibilityIdentifier("lattice-detail-chat")
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title).font(.system(size: 11.5, weight: .semibold)).foregroundStyle(LatticePalette.muted)
            content()
        }
    }

    private func linkRow(_ link: LatticeDetail.Link) -> some View {
        Button { open(link.id) } label: {
            HStack(spacing: 8) {
                LatticeAvatar(person: link.producer, size: 18)
                Text(link.title).font(.system(size: 13, weight: .semibold)).foregroundStyle(LatticePalette.ink).lineLimit(1)
                Spacer(minLength: 4)
                Label(link.status == .inProgress ? link.stateText : link.status.badge, systemImage: link.status.symbol)
                    .font(.system(size: 11, weight: .semibold)).lineLimit(1)
                    .foregroundStyle(LatticePalette.textTone(link.status, accent: LatticePalette.accent(link.producer)))
            }
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(LatticePalette.surface.opacity(0.85), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(LatticePalette.line.opacity(0.7), lineWidth: 0.5))
        }
        .buttonStyle(LatticePressStyle())
        .accessibilityLabel("\(link.title)、\(link.status.badge)")
    }

    private func waiterRow(_ waiter: LatticeDetail.Waiter) -> some View {
        Button { if let project = waiter.projectId, let card = waiter.cardId { openExternal(project, card) } } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 8) {
                    LatticeAvatar(person: waiter.producer, size: 18)
                    Text(waiter.title).font(.system(size: 13, weight: .semibold)).foregroundStyle(LatticePalette.ink).lineLimit(1)
                    Spacer(minLength: 4)
                    Text(waiter.stateText).font(.system(size: 11, weight: .semibold)).lineLimit(1)
                        .foregroundStyle(waiter.status.map { LatticePalette.textTone($0, accent: LatticePalette.accent(waiter.producer)) } ?? LatticePalette.muted)
                }
                Text(waiter.chart).font(.system(size: 11.5)).foregroundStyle(LatticePalette.muted).lineLimit(1)
                if !waiter.reason.isEmpty {
                    Text(verbatim: waiter.reason).font(.system(size: 11.5)).foregroundStyle(LatticePalette.muted).lineLimit(2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 10).padding(.vertical, 8)
            .background(LatticePalette.surface.opacity(0.85), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(LatticePalette.line.opacity(0.7), lineWidth: 0.5))
        }
        .buttonStyle(LatticePressStyle())
        .accessibilityLabel(waiter.accessibilityLabel)
    }

    private func linkChip(_ link: LatticeDetail.Link) -> some View {
        Button { open(link.id) } label: {
            HStack(spacing: 5) {
                LatticeAvatar(person: link.producer, size: 16)
                Text(link.title).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(LatticePalette.ink).lineLimit(1)
            }
            .padding(.horizontal, 9).padding(.vertical, 6)
            .background(LatticePalette.surface.opacity(0.85), in: Capsule())
            .overlay(Capsule().stroke(LatticePalette.line.opacity(0.7), lineWidth: 0.5))
        }
        .buttonStyle(LatticePressStyle())
        .accessibilityLabel("\(link.title)、\(link.status.badge)")
    }
}

/// 6行までで畳む、選んでコピーできる本文。長い時だけ「すべて表示」。
private struct LatticeClampedText: View {
    let text: String
    private let font = UIFont.systemFont(ofSize: 13.5)
    @State private var expanded = false
    @State private var width: CGFloat = 0

    private var overflows: Bool {
        width > 0 && (text as NSString).boundingRect(with: CGSize(width: width, height: .greatestFiniteMagnitude), options: .usesLineFragmentOrigin,
                                                     attributes: [.font: font], context: nil).height > font.lineHeight * 6 + 1
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            SelectableText(text, font: font, color: LatticePalette.ink, lineLimit: expanded ? 0 : 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
            if overflows {
                Button(expanded ? "閉じる" : "すべて表示") { expanded.toggle() }.font(.system(size: 13, weight: .semibold))
            }
        }
    }
}

/// 札を左から詰めて並べ、入らなければ次の行へ。
struct LatticeFlowLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        arrange(proposal: proposal, subviews: subviews).size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let arranged = arrange(proposal: proposal, subviews: subviews)
        for (index, point) in arranged.points.enumerated() {
            subviews[index].place(at: CGPoint(x: bounds.minX + point.x, y: bounds.minY + point.y), proposal: ProposedViewSize(arranged.sizes[index]))
        }
    }

    private func arrange(proposal: ProposedViewSize, subviews: Subviews) -> (size: CGSize, points: [CGPoint], sizes: [CGSize]) {
        let width = proposal.width ?? .infinity
        var points: [CGPoint] = [], sizes: [CGSize] = [], x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for subview in subviews {
            let natural = subview.sizeThatFits(.unspecified)
            // A chip wider than the row is narrowed to it (its title truncates); unclamped it widened the detail past its panel (a110).
            let size = natural.width > width ? subview.sizeThatFits(ProposedViewSize(width: width, height: nil)) : natural
            if x > 0 && x + size.width > width { x = 0; y += row + spacing; row = 0 }
            points.append(CGPoint(x: x, y: y))
            sizes.append(size)
            x += size.width + spacing
            row = max(row, size.height)
            widest = max(widest, x - spacing)
        }
        return (CGSize(width: widest, height: y + row), points, sizes)
    }
}
