import CryptoKit
import SwiftUI

// 決裁箱の画面（docs/architecture/modules/approval-box-extension/screen-spec.md）。色・札・カードはLatticeの意匠を使う。

/// Keeps the 決裁箱 read path (entry count + screen) running while the app is in front; 読み直す restarts it.
struct ApprovalsRunner: ViewModifier {
    @ObservedObject var model: ApprovalsModel
    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content.task(id: "\(scenePhase == .active)-\(model.readRequest)") {
            guard scenePhase == .active else { return }
            model.setRoster(store.bots)
            await model.run(api: store.api)
        }
        .onChange(of: store.bots) { _, bots in model.setRoster(bots) }
    }
}

/// 左のメニューの先頭の固定行（screen-spec 「Entry」A）。待ちが1件以上なら輪郭とグロー、0件なら静か。
struct ApprovalsEntryRow: View {
    @ObservedObject var model: ApprovalsModel
    let action: () -> Void

    var body: some View {
        let count = model.pendingCount
        let waiting = count > 0 && model.gate == .ready
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: "tray").font(.system(size: 17, weight: .semibold)).foregroundStyle(.white)
                    .frame(width: 38, height: 38).background(waiting ? BellTheme.violet : BellTheme.muted, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                VStack(alignment: .leading, spacing: 2) {
                    Text("決裁箱").font(.system(size: 15, weight: .bold)).foregroundStyle(BellTheme.ink)
                    Text(model.entrySubtitle).font(.system(size: 12)).foregroundStyle(BellTheme.muted).lineLimit(1)
                }
                Spacer(minLength: 6)
                if (model.summary?.urgent ?? 0) > 0 { Image(systemName: "bolt.fill").foregroundStyle(LatticePalette.amber).accessibilityHidden(true) }
                if waiting {
                    Text("\(count)").font(.system(size: 13, weight: .bold)).foregroundStyle(.white)
                        .padding(.horizontal, 9).padding(.vertical, 3).background(BellTheme.violet, in: Capsule())
                }
            }
            .padding(10)
            .background(.white.opacity(0.9), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(waiting ? BellTheme.violet.opacity(0.6) : BellTheme.line, lineWidth: waiting ? 1.6 : 1))
            .shadow(color: waiting ? BellTheme.violet.opacity(0.14) : .clear, radius: 8, y: 3)
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(waiting ? "決裁箱、回答待ち\(count)件" : "決裁箱、待っている決裁はありません")
        .accessibilityIdentifier("open-approvals")
    }
}

struct ApprovalsHomeView: View {
    @EnvironmentObject private var store: AppStore

    var body: some View { ApprovalsScreen(model: store.approvals) }
}

// MARK: Atoms

/// 決裁の文は範囲選択とコピーができる（screen-spec "Copy and quote"）。
private func selectable(_ text: String, _ size: CGFloat, _ weight: UIFont.Weight = .regular, color: Color = LatticePalette.muted,
                        strikethrough: Bool = false, lines: Int = 0, onTap: (() -> Void)? = nil) -> SelectableText {
    SelectableText(text, font: .systemFont(ofSize: size, weight: weight), color: color, strikethrough: strikethrough, lineLimit: lines, onTap: onTap)
}

private struct ApprovalBadge: View {
    let text: String
    let symbol: String
    var tone: Color = LatticePalette.muted

    var body: some View {
        Label { Text(text).lineLimit(1) } icon: { Image(systemName: symbol) }
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(LatticePalette.readable(tone, over: LatticePalette.lane))
            .padding(.horizontal, 8).padding(.vertical, 3)
            .background(tone.opacity(0.12), in: Capsule())
    }
}

/// 出どころの顔：BellTeamのメンバーは名簿の顔、外部は灰色の角丸の道具の札（メンバーの色とは混ざらない）。
private struct ApprovalOriginFace: View {
    @EnvironmentObject private var store: AppStore
    let decision: ApprovalDecision
    let size: CGFloat

    var body: some View {
        if decision.origin.isBellTeam {
            if let bot = store.bots.first(where: { $0.id == decision.requester?.botId }) {
                AvatarView(name: bot.displayName, avatar: bot.avatar, color: AvatarTone.accent(for: bot), size: size)
            } else {
                tile(nil, symbol: decision.origin.tileSymbol)
            }
        } else {
            tile(nil, symbol: decision.origin.tileSymbol)
        }
    }

    private func tile(_ text: String?, symbol: String?) -> some View {
        ZStack {
            RoundedRectangle(cornerRadius: size * 0.31, style: .continuous).fill(LatticePalette.unknown.opacity(0.22))
            if let symbol { Image(systemName: symbol).font(.system(size: size * 0.46, weight: .semibold)).foregroundStyle(LatticePalette.muted) }
            if let text { Text(text).font(.system(size: size * 0.46, weight: .bold, design: .rounded)).foregroundStyle(LatticePalette.muted) }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

private struct ApprovalCard: View {
    let decision: ApprovalDecision
    let selected: Bool
    let done: Bool
    var chatInset = false
    var onTap: () -> Void = {}

    var body: some View {
        let held = decision.isHeld
        let cancelled = decision.status == "cancelled"
        HStack(alignment: .top, spacing: 0) {
            if decision.isUrgent && decision.isOpen { Rectangle().fill(LatticePalette.amber).frame(width: 4) }
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    if done {
                        ApprovalBadge(text: cancelled ? String(localized: "取り下げ") : String(localized: "回答済み"), symbol: cancelled ? "xmark" : "checkmark.seal", tone: LatticePalette.muted)
                    } else if held {
                        ApprovalBadge(text: String(localized: "保留"), symbol: "pause", tone: LatticePalette.muted)
                    } else {
                        ApprovalBadge(text: String(localized: "回答待ち"), symbol: "tray", tone: BellTheme.violet)
                    }
                    if decision.isUrgent && decision.isOpen { ApprovalBadge(text: String(localized: "急ぎ"), symbol: "bolt.fill", tone: LatticePalette.amber) }
                    if decision.origin.isExternal { ApprovalBadge(text: String(localized: "外部から"), symbol: "arrow.down.right", tone: LatticePalette.muted) }
                    Spacer(minLength: 4)
                    Text(LatticeTime.since(decision.createdAt, now: Date())).font(.system(size: 11)).foregroundStyle(LatticePalette.muted)
                }
                HStack(spacing: 8) {
                    ApprovalOriginFace(decision: decision, size: 22)
                    selectable(ApprovalText.originCaption(decision), 12.5, .semibold, lines: 1, onTap: onTap)
                }
                selectable(decision.title, 15, .semibold, color: LatticePalette.ink, strikethrough: cancelled, lines: 2, onTap: onTap)
                if done {
                    if cancelled, let reason = decision.cancelReason, !reason.isEmpty {
                        selectable(reason, 12.5, lines: 2, onTap: onTap)
                    } else if let answer = decision.answer {
                        HStack(spacing: 6) {
                            selectable(String(localized: "あなたの答え：\(answerText(answer))"), 12.5, lines: 1, onTap: onTap)
                            Text(LatticeTime.stopTime(answer.answeredAt, now: Date()))
                        }
                        .font(.system(size: 12.5)).foregroundStyle(LatticePalette.muted)
                        deliveryBadge
                    }
                } else {
                    let note: String = held ? (decision.origin.isExternal ? ApprovalText.heldExternal : ApprovalText.held) : decision.linkNote
                    let noteTone: Color = decision.linkIsMuted || held ? LatticePalette.muted : BellTheme.violet
                    Label { selectable(note, 12, color: noteTone, lines: 2, onTap: onTap) } icon: {
                        Image(systemName: decision.linkIsMuted ? "link.badge.plus" : "link")
                    }
                    .font(.system(size: 12)).foregroundStyle(noteTone)
                    HStack(spacing: 6) {
                        if let deadline = ApprovalText.deadline(decision.deadline) {
                            ApprovalBadge(text: deadline, symbol: "clock", tone: LatticePalette.muted)
                        }
                        if decision.recommended != nil { ApprovalBadge(text: String(localized: "推奨あり"), symbol: "star", tone: BellTheme.violet) }
                    }
                }
            }
            .padding(14)
            .padding(.trailing, chatInset ? 28 : 0)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(LatticePalette.surface.opacity(held || done ? 0.7 : 1), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous)
            .strokeBorder(held ? LatticePalette.line : (selected || (!done && decision.isPending) ? BellTheme.violet.opacity(selected ? 0.9 : 0.5) : LatticePalette.line),
                          style: StrokeStyle(lineWidth: selected ? 2 : 1.2, dash: held ? [5, 4] : [])))
        .shadow(color: !done && decision.isPending ? BellTheme.violet.opacity(0.12) : .clear, radius: 10, y: 4)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(accessibility)
        .accessibilityIdentifier("approval-card")
    }

    private func answerText(_ answer: ApprovalAnswer) -> String {
        if let id = answer.optionId, let option = decision.options.first(where: { $0.id == id }) { return option.label }
        if answer.secretSubmitted == true { return String(localized: "秘密情報を送りました") }
        return String(localized: "指示を返しました")
    }

    @ViewBuilder private var deliveryBadge: some View {
        switch decision.delivery {
        case "delivered", "fetched": ApprovalBadge(text: String(localized: "届きました"), symbol: "checkmark", tone: LatticePalette.live)
        case "unknown": ApprovalBadge(text: String(localized: "届いたか不明"), symbol: "questionmark", tone: LatticePalette.amber)
        default: EmptyView()
        }
    }

    private var accessibility: String {
        var parts = [done ? String(localized: "回答済み") : (decision.isHeld ? String(localized: "保留") : String(localized: "回答待ち"))]
        if decision.isUrgent && decision.isOpen { parts.append(String(localized: "急ぎ")) }
        if decision.origin.isExternal { parts.append(String(localized: "外部から")) }
        parts += [decision.title, ApprovalText.originCaption(decision)]
        if let deadline = ApprovalText.deadline(decision.deadline) { parts.append(deadline) }
        if !done { parts.append(decision.linkNote) }
        return parts.listJoined()
    }
}

// MARK: Screen

private struct ApprovalsScreen: View {
    enum Tab: CaseIterable { case pending, held, done }
    enum Origin: CaseIterable {
        case all, bellteam, external
        var title: String {
            switch self {
            case .all: String(localized: "すべて")
            case .bellteam: "BellTeam"
            case .external: String(localized: "外部")
            }
        }
    }

    @ObservedObject var model: ApprovalsModel
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openWindow) private var openWindow
    @State private var tab = Tab.pending
    @State private var origin = Origin.all
    @State private var selected: String?
    @State private var sheet: String?
    @State private var isWide = false

    private func matches(_ d: ApprovalDecision) -> Bool {
        switch origin {
        case .all: true
        case .bellteam: d.origin.isBellTeam
        case .external: d.origin.isExternal
        }
    }

    private var pending: [ApprovalDecision] { model.open.filter(\.isPending) }
    private var held: [ApprovalDecision] { model.open.filter(\.isHeld) }
    private func count(_ list: [ApprovalDecision], _ o: Origin) -> Int {
        list.filter { o == .all ? true : (o == .bellteam ? $0.origin.isBellTeam : $0.origin.isExternal) }.count
    }
    private var currentList: [ApprovalDecision] { tab == .pending ? pending : (tab == .held ? held : model.done) }

    var body: some View {
        GeometryReader { area in
            // One limit for the layout and the tap: list 500 + detail 520 + connection 340 (screen-spec).
            let wide = area.size.width >= 1360
            VStack(spacing: 0) {
                header(wide: wide)
                Divider()
                content(wide: wide, width: area.size.width)
            }
            .background(LatticePalette.canvas)
            .onChange(of: wide, initial: true) { _, wide in isWide = wide }
        }
        .navigationTitle("決裁箱")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: tab) { if tab == .done, !model.doneLoaded { await model.loadDone(more: false) } }
        .task(id: selected) { if let id = selected { await model.refreshLink(id, api: store.api) } }
        .onChange(of: model.openRequest, initial: true) { _, id in
            guard let id else { return }
            model.openRequest = nil
            tab = .pending
            select(id)
        }
        .sheet(item: Binding(get: { sheet.map(SheetID.init) }, set: { sheet = $0?.id })) { item in
            ApprovalDetailView(model: model, id: item.id, onClose: { sheet = nil }, openChart: openChart)
                .environmentObject(store)
                .presentationDetents([.large])
        }
    }

    private struct SheetID: Identifiable { let id: String }

    private func select(_ id: String) {
        selected = id
        BellCrashContext.shared?.note(.approval_selected)
        if tab != .done, let d = model.decision(id), d.isHeld { tab = .held } else if let d = model.decision(id), !d.isOpen { tab = .done }
    }

    private func open(_ d: ApprovalDecision, wide: Bool) {
        selected = d.id
        BellCrashContext.shared?.note(.approval_selected)
        if !wide { sheet = d.id }
    }

    /// BellTeamの決裁でメンバーが名簿にいる時だけ、その人のチャットへ飛べる。外部の決裁はメンバーがいないので出さない。
    private func chatBotId(_ d: ApprovalDecision) -> String? {
        guard d.origin.isBellTeam, let id = d.requester?.botId, store.bots.contains(where: { $0.id == id }) else { return nil }
        return id
    }

    private func openChat(_ botId: String, quoting d: ApprovalDecision) {
        store.approvalsScreenOpen = false
        store.openConversation(.bot(botId))
        store.draft(for: .bot(botId)).quoteDecision(title: d.title, context: d.context)
        #if targetEnvironment(macCatalyst)
        MainWindow.bringToFront(open: { openWindow(id: MainWindow.id) }) { _ in }
        #endif
    }

    private func openChart(_ link: ApprovalLink, _ card: String?) {
        store.openLatticeCard(project: link.chart.projectId, card: card)
        #if targetEnvironment(macCatalyst)
        MainWindow.bringToFront("lattice", open: { openWindow(id: "lattice") }) { _ in }
        #endif
    }

    // MARK: Header

    private func header(wide: Bool) -> some View {
        let summary = model.summary
        let ring = LatticeRing(done: summary?.answeredToday ?? 0, total: max(summary?.filedToday ?? 0, summary?.answeredToday ?? 0), size: 38)
        return VStack(spacing: 10) {
            HStack(spacing: 12) {
                Label { Text("決裁箱") } icon: { Image(systemName: "tray") }
                    .font(.system(size: 15, weight: .bold)).foregroundStyle(BellTheme.violet)
                    // The title never wraps inside a word.
                    .lineLimit(1).fixedSize()
                    .padding(.horizontal, 12).padding(.vertical, 6).background(BellTheme.violet.opacity(0.12), in: Capsule())
                if let summary, summary.pending > 0 {
                    Text("\(summary.pending)").font(.system(size: 12, weight: .bold)).foregroundStyle(.white)
                        .padding(.horizontal, 8).padding(.vertical, 2).background(BellTheme.violet, in: Capsule())
                        .accessibilityLabel("回答待ち\(summary.pending)件")
                }
                if showsData { livePill }
                Spacer(minLength: 8)
                if wide && showsData { segmented; Spacer(minLength: 8) }
                if summary != nil && showsData {
                    // A narrow header keeps the ring and drops the caption instead of wrapping it.
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: 6) { ring; Text("今日の回答").font(.system(size: 11)).foregroundStyle(LatticePalette.muted).lineLimit(1).fixedSize() }
                        ring.accessibilityLabel("今日の回答")
                    }
                }
                Button { model.reread() } label: { Image(systemName: "arrow.clockwise") }
                    .accessibilityLabel("読み直す").accessibilityIdentifier("approvals-reread")
            }
            if !wide && showsData { segmented }
            if showsData, let summary {
                HStack(spacing: 14) {
                    counter("待ち", summary.pending); counter("急ぎ", summary.urgent); counter("保留", summary.held)
                    Spacer(minLength: 0)
                }
            }
        }
        .padding(.horizontal, 16).padding(.vertical, 10)
        .background(LatticePalette.surface)
    }

    /// The gates (not entitled, not connected, …) draw no list controls: there is nothing to count or switch.
    private var showsData: Bool { model.gate == .ready || model.gate == .reconnecting || model.gate == .loading }

    private func counter(_ label: LocalizedStringKey, _ value: Int) -> some View {
        HStack(spacing: 4) {
            Text(label).foregroundStyle(LatticePalette.muted)
            Text("\(value)").fontWeight(.bold).foregroundStyle(LatticePalette.ink).monospacedDigit()
        }
        .font(.system(size: 12.5)).accessibilityElement(children: .combine)
    }

    private var livePill: some View {
        let live = model.gate == .ready
        return HStack(spacing: 5) {
            Circle().fill(live ? LatticePalette.live : LatticePalette.amber).frame(width: 7, height: 7)
            Text(live ? "ライブ" : "再接続中").font(.system(size: 12, weight: .semibold))
        }
        .foregroundStyle(LatticePalette.muted)
        .padding(.horizontal, 9).padding(.vertical, 4).background(LatticePalette.lane, in: Capsule())
    }

    private var segmented: some View {
        Picker(String(localized: "settings.display.title", defaultValue: "表示"), selection: $tab) {
            Text("待ち \(summaryCount(.pending))").tag(Tab.pending)
            Text("保留 \(summaryCount(.held))").tag(Tab.held)
            Text("済み").tag(Tab.done)
        }
        .pickerStyle(.segmented).frame(maxWidth: 340)
        .accessibilityIdentifier("approvals-tabs")
    }

    private func summaryCount(_ t: Tab) -> Int { t == .pending ? (model.summary?.pending ?? pending.count) : (model.summary?.held ?? held.count) }

    // MARK: Body

    @ViewBuilder private func content(wide: Bool, width: CGFloat) -> some View {
        switch model.gate {
        case .loading:
            ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .ready, .reconnecting:
            ZStack(alignment: .top) {
                if wide {
                    HStack(spacing: 0) {
                        list(wide: true).frame(width: 500)
                        Divider()
                        detailColumn.frame(width: 520)
                        Divider()
                        chainColumn.frame(maxWidth: .infinity)
                    }
                } else {
                    list(wide: false)
                }
                if model.stale {
                    HStack(spacing: 10) {
                        Text(ApprovalBoxWords.reconnecting).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(LatticePalette.ink)
                        Button(ApprovalBoxWords.retryNow) { model.link.retryNow() }.font(.system(size: 12.5, weight: .semibold))
                    }
                    .padding(.horizontal, 12).padding(.vertical, 6).background(.regularMaterial, in: Capsule()).padding(.top, 8)
                }
            }
            .opacity(model.stale ? 0.55 : 1)
            .animation(.easeInOut(duration: 0.2), value: model.stale)
        case .join:
            ChildJoinView(source: model.link)
        case .notEntitled, .updateRequired, .adding:
            ApprovalGateView(model: model)
        }
    }

    private func list(wide: Bool) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 10) {
                if tab != .done { originFilter }
                if tab == .done { doneList } else { openList }
                disconnectRow
            }
            .padding(14)
            .padding(.top, model.stale ? 44 : 0) // room for the 再接続 band, which lies over the list
            .padding(.bottom, wide ? 0 : 70)
        }
        .refreshable { model.reread() }
    }

    /// 「つなぎを外す」 (two steps): this device leaves the Owner's Approval Box; BellTeam's own sign-in stays.
    private var disconnectRow: some View { ChildJoinLiveBlock(source: model.link).padding(.top, 14) }

    private var originFilter: some View {
        VStack(alignment: .leading, spacing: 6) {
            Picker("出どころ", selection: $origin) {
                ForEach(Origin.allCases, id: \.self) { o in Text("\(o.title) \(count(tab == .held ? held : pending, o))").tag(o) }
            }
            .pickerStyle(.segmented).accessibilityIdentifier("approvals-origin")
            let hidden = origin == .bellteam ? count(tab == .held ? held : pending, .external) : 0
            if hidden > 0 {
                HStack(spacing: 8) {
                    Text(ApprovalText.filter(hidden: hidden)).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(LatticePalette.amberText)
                    Button("すべてを見る") { origin = .all }.font(.system(size: 12.5, weight: .semibold))
                }
            }
        }
    }

    @ViewBuilder private var openList: some View {
        let first = (tab == .held ? [] : pending.filter(matches))
        let second = (tab == .pending ? held.filter(matches) : (tab == .held ? held.filter(matches) : []))
        if first.isEmpty && second.isEmpty {
            empty(summaryCount(.pending) + summaryCount(.held) == 0 ? ApprovalText.empty : String(localized: "この条件の決裁はありません。"), showDone: true)
        }
        ForEach(first) { d in cardButton(d, done: false) }
        if tab == .pending && !second.isEmpty {
            HStack { Text("保留").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(LatticePalette.muted); Rectangle().fill(LatticePalette.line).frame(height: 1) }
                .padding(.top, 6)
        }
        if tab != .held || first.isEmpty { ForEach(second) { d in cardButton(d, done: false) } }
    }

    @ViewBuilder private var doneList: some View {
        if !model.doneLoaded {
            ProgressView().frame(maxWidth: .infinity).padding(.top, 40)
        } else if model.done.isEmpty {
            empty(ApprovalText.noDone, showDone: false)
        } else {
            let groups = Dictionary(grouping: model.done) { LatticeTime.tokyo.startOfDay(for: LatticeTime.date($0.updatedAt) ?? .distantPast) }
            ForEach(groups.keys.sorted(by: >), id: \.self) { day in
                Text(LatticeTime.dayHeading(day, now: Date())).font(.system(size: 12, weight: .semibold)).foregroundStyle(LatticePalette.muted).padding(.top, 4)
                ForEach(groups[day] ?? []) { d in cardButton(d, done: true) }
            }
        }
    }

    private func empty(_ text: String, showDone: Bool) -> some View {
        VStack(spacing: 10) {
            Image(systemName: "tray").font(.system(size: 30)).foregroundStyle(LatticePalette.muted)
            Text(text).font(.system(size: 14)).foregroundStyle(LatticePalette.muted).multilineTextAlignment(.center)
            if showDone { Button("済みを見る") { tab = .done } }
        }
        .frame(maxWidth: .infinity).padding(.top, 40)
        .accessibilityIdentifier("approvals-empty")
    }

    private func cardButton(_ d: ApprovalDecision, done: Bool) -> some View {
        let chat = chatBotId(d)
        return ZStack(alignment: .bottomTrailing) {
            // Not a Button: a button swallows the touches of the selectable text inside it.
            ApprovalCard(decision: d, selected: selected == d.id, done: done, chatInset: chat != nil) { open(d, wide: isWide) }
                .contentShape(Rectangle())
                .onTapGesture { open(d, wide: isWide) }
                .accessibilityAddTraits(.isButton)
                .accessibilityAction { open(d, wide: isWide) }
            if let chat {
                Button { openChat(chat, quoting: d) } label: {
                    Image(systemName: "bubble.left.and.text.bubble.right").font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(BellTheme.violet).frame(width: 36, height: 36).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .padding(6)
                .accessibilityLabel(Text("チャットを開く"))
                .accessibilityIdentifier("approval-card-chat")
            }
        }
        .transition(.scale(scale: 0.92).combined(with: .opacity))
    }

    private var detailColumn: some View {
        Group {
            if let id = selected, model.decision(id) != nil {
                // A new view per decision: its fields, scroll and typed secret never carry over (approvals.md).
                ApprovalDetailView(model: model, id: id, onClose: nil, openChart: openChart, showsChain: false).id(id)
            } else {
                VStack(spacing: 8) {
                    Image(systemName: "tray").font(.system(size: 28)).foregroundStyle(LatticePalette.muted)
                    Text("決裁を選ぶと、ここに詳細が出ます。").font(.system(size: 13.5)).foregroundStyle(LatticePalette.muted)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
    }

    private var chainColumn: some View {
        ScrollView {
            if let id = selected, let d = model.decision(id) { ApprovalChainPanel(decision: d, openChart: openChart).padding(16) }
        }
        .background(LatticePalette.lane.opacity(0.5))
    }
}

// MARK: Detail

private struct ApprovalDetailView: View {
    typealias Choice = ApprovalsModel.Choice

    @ObservedObject var model: ApprovalsModel
    let id: String
    let onClose: (() -> Void)?
    let openChart: (ApprovalLink, String?) -> Void
    var showsChain = true
    @EnvironmentObject private var store: AppStore
    @Environment(\.openURL) private var openURL
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var choosingFile = false
    @State private var fileError: String?
    @State private var copied = false
    @State private var viewing: ApprovalAttachment?
    @State private var secret = ""
    @State private var secretShown = false

    // Typed input lives in the model, per decision.
    private var input: ApprovalsModel.AnswerInput {
        get { model.inputs[id] ?? .init() }
        nonmutating set { model.inputs[id] = newValue }
    }
    private func binding<V>(_ path: WritableKeyPath<ApprovalsModel.AnswerInput, V>) -> Binding<V> {
        Binding(get: { input[keyPath: path] }, set: { input[keyPath: path] = $0 })
    }
    private var choice: Choice? { input.choice }
    private func choose(_ choice: Choice) { input.choose(choice) }
    private var draft: String { input.draft }
    private var comment: String { input.comment }
    private var files: [PendingFile] { get { input.files } nonmutating set { input.files = newValue } }

    var body: some View {
        if let d = model.decision(id) {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    top(d)
                    if d.origin.isExternal { externalBlock(d) }
                    section("背景") { linkified(d.context) }
                    if !d.requestAttachments.isEmpty { section("添付") { attachments(d) } }
                    if let recommended = d.recommended, d.isOpen, !d.isSecret {
                        Label { selectable(String(localized: "AIの推奨：\(recommended.label)"), 13.5, .semibold, color: BellTheme.violet) } icon: { Image(systemName: "star") }
                            .font(.system(size: 13.5, weight: .semibold)).foregroundStyle(BellTheme.violet)
                    }
                    actions(d)
                    if showsChain { ApprovalChainPanel(decision: d, openChart: openChart) }
                    history(d)
                }
                .padding(18)
            }
            .background(LatticePalette.surface)
            .onChange(of: d.version) { _, _ in if choice != nil, d.amended.is { input.amended() } }
            .accessibilityIdentifier("approval-detail")
        }
    }

    private func top(_ d: ApprovalDecision) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                if d.isOpen {
                    ApprovalBadge(text: d.isHeld ? String(localized: "保留") : String(localized: "回答待ち"), symbol: d.isHeld ? "pause" : "tray", tone: d.isHeld ? LatticePalette.muted : BellTheme.violet)
                } else {
                    ApprovalBadge(text: d.status == "cancelled" ? String(localized: "取り下げ") : String(localized: "回答済み"), symbol: d.status == "cancelled" ? "xmark" : "checkmark.seal")
                }
                if d.isUrgent && d.isOpen { ApprovalBadge(text: String(localized: "急ぎ"), symbol: "bolt.fill", tone: LatticePalette.amber) }
                if d.origin.isExternal { ApprovalBadge(text: String(localized: "外部から"), symbol: "arrow.down.right") }
                if d.amended.is { ApprovalBadge(text: String(localized: "修正あり"), symbol: "pencil", tone: BellTheme.violet) }
                Spacer()
                if let onClose { Button(action: onClose) { Image(systemName: "xmark.circle.fill").font(.title3) }.foregroundStyle(LatticePalette.muted).accessibilityLabel("閉じる") }
            }
            selectable(d.title, 19, .bold, color: LatticePalette.ink)
            HStack(spacing: 8) {
                ApprovalOriginFace(decision: d, size: 24)
                selectable(ApprovalText.originCaption(d), 13, .semibold)
            }
            HStack(spacing: 12) {
                selectable(String(localized: "受付 \(LatticeTime.jstText(d.createdAt))"), 12)
                if let deadline = ApprovalText.deadline(d.deadline) { selectable(deadline, 12) }
            }
            if d.amended.is, let note = d.amended.note, !note.isEmpty {
                selectable(note, 12.5, color: BellTheme.violet)
            }
        }
    }

    private func externalBlock(_ d: ApprovalDecision) -> some View {
        HStack(alignment: .top, spacing: 12) {
            ApprovalOriginFace(decision: d, size: 34)
            VStack(alignment: .leading, spacing: 3) {
                selectable(String(localized: "BellTeamの外から届いた決裁です"), 13.5, .bold, color: LatticePalette.ink)
                selectable(d.origin.toolName + (d.origin.viaText.isEmpty ? "" : " · \(d.origin.viaText)"), 12.5)
                if let label = d.origin.sessionLabel, !label.isEmpty { selectable(label, 12.5) }
            }
        }
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(LatticePalette.lane, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func section<Content: View>(_ title: LocalizedStringKey, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(title).font(.system(size: 11.5, weight: .semibold)).foregroundStyle(LatticePalette.muted)
            content()
        }
    }

    /// 背景: plain text; a link opens the browser in one tap.
    private func linkified(_ text: String) -> some View {
        let attributed = NSMutableAttributedString(string: text, attributes: [.font: UIFont.systemFont(ofSize: 14), .foregroundColor: UIColor(LatticePalette.ink)])
        let detector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)
        for match in detector?.matches(in: text, range: NSRange(text.startIndex..., in: text)) ?? [] {
            if let url = match.url, ["http", "https"].contains(url.scheme) { attributed.addAttribute(.link, value: url, range: match.range) }
        }
        return SelectableText(text: attributed)
    }

    private func attachments(_ d: ApprovalDecision) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 10) {
                ForEach(d.requestAttachments) { a in
                    Button { viewing = a } label: { ApprovalImage(link: model.link, attachment: a, side: 96) }.buttonStyle(.plain)
                }
            }
        }
        .sheet(item: $viewing) { a in
            ApprovalImage(link: model.link, attachment: a, side: nil).padding().presentationDetents([.large])
        }
    }

    // MARK: Actions

    @ViewBuilder private func actions(_ d: ApprovalDecision) -> some View {
        let sending = model.sending.contains(d.id)
        VStack(alignment: .leading, spacing: 10) {
            if d.status == "answered" {
                answered(d)
            } else if d.status == "cancelled" {
                if let reason = d.cancelReason, !reason.isEmpty { selectable(String(localized: "AIが取り下げました：\(reason)"), 13.5) }
            } else if d.isPending {
                // The form stays in the tree while sending: swapping it under a moving pointer crashed UIKit's hit test on Mac.
                Group { if d.isSecret { secretEntry(d) } else if let choice { confirm(d, choice) } else { options(d) } }.disabled(sending)
                if sending {
                    HStack(spacing: 8) { ProgressView(); Text("答えを送っています…") }.font(.system(size: 14, weight: .semibold)).foregroundStyle(LatticePalette.muted)
                }
            } else {
                Button("保留を戻す") { Task { await model.hold(d, hold: false) } }.buttonStyle(.bordered).disabled(sending)
            }
            if let note = model.notes[d.id] { noteView(note) }
            if d.isPending && choice == nil && !d.isSecret {
                Button { Task { await model.hold(d, hold: true) } } label: { Label("保留にする", systemImage: "pause") }
                    .font(.system(size: 13.5, weight: .semibold)).buttonStyle(.bordered).disabled(sending)
                    .accessibilityIdentifier("approval-hold")
            }
        }
    }

    /// 秘密カード: the value lives only in `secret`; it is taken out and the field emptied before the call, whatever the result (approvals.md).
    private func secretEntry(_ d: ApprovalDecision) -> some View {
        section("秘密情報を入力") {
            VStack(alignment: .leading, spacing: 10) {
                Text("入力した内容は、この端末には保存されません。").font(.system(size: 12.5)).foregroundStyle(LatticePalette.muted)
                HStack(spacing: 8) {
                    Group { if secretShown { TextField("秘密情報", text: $secret, prompt: BellTheme.prompt("秘密情報")) } else { SecureField("秘密情報", text: $secret, prompt: BellTheme.prompt("秘密情報")) } }
                        .textInputAutocapitalization(.never).autocorrectionDisabled().textContentType(.password)
                        .accessibilityIdentifier("approval-secret-input")
                    Button { secretShown.toggle() } label: { Image(systemName: secretShown ? "eye.slash" : "eye").padding(6) }
                        .buttonStyle(.plain).accessibilityLabel(secretShown ? "隠す" : "表示").accessibilityIdentifier("approval-secret-reveal")
                }
                .padding(10).background(LatticePalette.lane, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                HStack {
                    Button("送信") { let value = secret; clearSecret(); Task { await model.submitSecret(d, secret: value) } }
                        .buttonStyle(.borderedProminent).disabled(secret.isEmpty).accessibilityIdentifier("approval-secret-submit")
                    Button("キャンセル") { clearSecret(); Task { await model.cancelSecret(d) } }
                        .buttonStyle(.bordered).accessibilityIdentifier("approval-secret-cancel")
                }
            }
        }
        .onDisappear { clearSecret() }
    }

    private func clearSecret() { secret = ""; secretShown = false }

    private func options(_ d: ApprovalDecision) -> some View {
        section("答えを選ぶ") {
            VStack(spacing: 8) {
                ForEach(d.options) { o in
                    Button { withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.15)) { choose(.option(o.id)) } } label: {
                        HStack {
                            Text(verbatim: o.label).multilineTextAlignment(.leading)
                            Spacer(minLength: 6)
                            if o.recommended { Text("推奨").font(.system(size: 11, weight: .bold)).padding(.horizontal, 6).padding(.vertical, 2).background(.white.opacity(0.25), in: Capsule()) }
                        }
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(o.recommended ? .white : LatticePalette.ink)
                        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                        .background(o.recommended ? AnyShapeStyle(BellTheme.violet) : AnyShapeStyle(LatticePalette.lane), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .contextMenu { Button { UIPasteboard.general.string = o.label } label: { Label("コピー", systemImage: "doc.on.doc") } }
                    .accessibilityLabel(o.recommended ? [o.label, String(localized: "推奨")].listJoined() : o.label)
                }
                Button { choose(.text) } label: { Label("選ばずに、指示を書いて返す", systemImage: "pencil") }
                    .font(.system(size: 13.5, weight: .semibold)).padding(.top, 2)
                    .accessibilityIdentifier("approval-text-answer")
            }
        }
    }

    @ViewBuilder private func confirm(_ d: ApprovalDecision, _ choice: Choice) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            switch choice {
            case .option(let id):
                let label = d.options.first { $0.id == id }?.label ?? ""
                selectable(ApprovalText.confirm(label: label, d: d), 14, .semibold, color: LatticePalette.ink)
                TextField("コメント（任意）", text: binding(\.comment), prompt: BellTheme.prompt("コメント（任意）"), axis: .vertical).lineLimit(1...5)
                    .padding(8).background(LatticePalette.lane, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .accessibilityIdentifier("approval-comment")
                attachments()
                HStack {
                    Button("答える") {
                        let note = comment.trimmingCharacters(in: .whitespacesAndNewlines)
                        let attached = files
                        Task { await model.answer(d, optionId: id, text: note.isEmpty ? nil : note, files: attached) }
                    }
                        .buttonStyle(.borderedProminent).accessibilityIdentifier("approval-confirm")
                    Button("やめる") { resetAnswerInput() }.buttonStyle(.bordered)
                }
            case .text:
                TextEditor(text: binding(\.draft)).frame(minHeight: 100).padding(6)
                    .background(LatticePalette.lane, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(alignment: .topLeading) { if draft.isEmpty { Text("AIへの指示を書いてください").foregroundStyle(LatticePalette.muted).padding(12).allowsHitTesting(false) } }
                let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty {
                    selectable(String(localized: "この指示で返しますか？ 答えると、\(d.addressee)に届きます。"), 14, .semibold, color: LatticePalette.ink)
                }
                attachments()
                HStack {
                    Button("指示を送る") { let attached = files; Task { await model.answer(d, optionId: nil, text: trimmed.isEmpty ? nil : trimmed, files: attached) } }
                        .buttonStyle(.borderedProminent).disabled(trimmed.isEmpty && files.isEmpty).accessibilityIdentifier("approval-text-confirm")
                    Button("やめる") { resetAnswerInput() }.buttonStyle(.bordered)
                }
            }
        }
        .padding(12).background(BellTheme.violet.opacity(0.07), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .fileImporter(isPresented: $choosingFile, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            do { files += try result.get().map(PendingFile.init(fileURL:)); fileError = nil }
            catch { fileError = String(localized: "ファイルを読み込めませんでした。") }
        }
    }

    private func resetAnswerInput() { model.inputs[id]?.stop(); fileError = nil }

    /// Files go with the answer; each can be taken off before sending. The size limit (20 MB each) is the server's and shows when the send is refused.
    @ViewBuilder private func attachments() -> some View {
        ForEach(files) { file in
            HStack {
                Label { Text(verbatim: file.name).lineLimit(1) } icon: { Image(systemName: "paperclip") }.font(.system(size: 13))
                Spacer()
                Button { files.removeAll { $0.id == file.id } } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.plain).accessibilityLabel("添付ファイル\(file.name)を外す")
            }
        }
        Button { choosingFile = true } label: { Label("ファイルを添付", systemImage: "paperclip") }
            .font(.system(size: 13.5, weight: .semibold)).accessibilityIdentifier("approval-attach")
        if let fileError { Text(fileError).font(.system(size: 12.5)).foregroundStyle(BellTheme.danger) }
    }

    @ViewBuilder private func answered(_ d: ApprovalDecision) -> some View {
        if let answer = d.answer, answer.secretSubmitted == true {
            section("あなたの答え") {
                VStack(alignment: .leading, spacing: 6) {
                    Label { selectable(String(localized: "秘密情報を送りました（内容は保存していません）"), 14.5, .semibold, color: LatticePalette.ink) } icon: { Image(systemName: "lock") }.font(.system(size: 14.5, weight: .semibold))
                    selectable(LatticeTime.jstText(answer.answeredAt), 12)
                }
                .foregroundStyle(LatticePalette.ink)
            }
        } else if let answer = d.answer {
            section("あなたの答え") {
                VStack(alignment: .leading, spacing: 6) {
                    if let optionId = answer.optionId, let label = d.options.first(where: { $0.id == optionId })?.label {
                        Label { selectable(label, 14.5, .semibold, color: LatticePalette.ink) } icon: { Image(systemName: "checkmark.seal") }.font(.system(size: 14.5, weight: .semibold))
                    }
                    if let text = answer.text, !text.isEmpty { selectable(text, 14, color: LatticePalette.ink) }
                    ForEach(answer.attachments) { a in Label { selectable(a.name, 12.5, color: LatticePalette.ink) } icon: { Image(systemName: "paperclip") }.font(.system(size: 12.5)) }
                    selectable(LatticeTime.jstText(answer.answeredAt), 12)
                }
                .foregroundStyle(LatticePalette.ink)
            }
            if model.notes[d.id] == nil {
                let banner = ApprovalText.answerBanner(d)
                noteView(.init(text: banner.text, tone: banner.tone))
            }
            if d.delivery == "unknown" {
                Button { UIPasteboard.general.string = d.resumePhrase; copied = true
                    Task { try? await Task.sleep(for: .seconds(2)); copied = false } } label: {
                    Label(copied ? "コピーしました" : "再開の文をコピー", systemImage: copied ? "checkmark" : "doc.on.doc")
                }
                .buttonStyle(.bordered).accessibilityIdentifier("approval-copy-resume")
            }
        }
    }

    private func noteView(_ note: ApprovalsModel.Note) -> some View {
        selectable(note.text, 13.5, .semibold, color: note.tone.color)
            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
            .background(note.tone.color.opacity(0.1), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .accessibilityIdentifier("approval-note")
    }

    private func history(_ d: ApprovalDecision) -> some View {
        section("経過") {
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(d.history.enumerated()), id: \.offset) { _, entry in
                    if let text = Self.historyText(entry) {
                        HStack(alignment: .top, spacing: 8) {
                            SelectableText(LatticeTime.jstText(entry.at), font: .monospacedDigitSystemFont(ofSize: 12.5, weight: .regular), color: LatticePalette.muted)
                            selectable(text, 12.5, color: LatticePalette.ink)
                        }
                    }
                }
            }
        }
    }

    static var fieldWords: [String: String] { ["title": String(localized: "件名"), "context": String(localized: "背景"), "options": String(localized: "選択肢"), "deadline": String(localized: "期限"), "urgency": String(localized: "急ぎ度"), "recommendation": String(localized: "推奨")] }

    static func historyText(_ entry: ApprovalHistoryEntry) -> String? {
        switch entry.kind {
        case "created": return String(localized: "依頼を受け付けました")
        case "amended":
            let fields = (entry.fields ?? []).compactMap { fieldWords[$0] }
            return fields.isEmpty ? String(localized: "内容を直しました（修正あり）") : String(localized: "内容を直しました（修正あり）：\(fields.listJoined(.dot))")
        case "held": return String(localized: "保留にしました")
        case "unheld": return String(localized: "保留を戻しました")
        case "answered": return String(localized: "答えました")
        case "cancelled": return String(localized: "取り下げられました")
        default: return nil
        }
    }
}

// MARK: Attachment image (size and sha256 are checked against the body)

private struct ApprovalImage: View {
    let link: ApprovalBoxLink
    let attachment: ApprovalAttachment
    let side: CGFloat?
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFit()
                    .frame(width: side, height: side)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .accessibilityLabel("添付の画像 \(attachment.name)")
            } else {
                RoundedRectangle(cornerRadius: 10, style: .continuous).fill(LatticePalette.lane)
                    .frame(width: side ?? 200, height: side ?? 200)
                    .overlay { if failed { Text("画像を確かめられませんでした").font(.system(size: 11)).foregroundStyle(LatticePalette.muted).padding(6) } else { ProgressView() } }
            }
        }
        .task {
            guard let data = link.blob(attachment.id), data.count == attachment.size,
                  SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == attachment.sha256.lowercased(),
                  let picture = UIImage(data: data) else { failed = true; return }
            image = picture
        }
    }
}

// MARK: 工程とのつながり

private struct ApprovalChainPanel: View {
    let decision: ApprovalDecision
    let openChart: (ApprovalLink, String?) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("工程とのつながり").font(.system(size: 11.5, weight: .semibold)).foregroundStyle(LatticePalette.muted)
            if let link = decision.link {
                ForEach(Array(link.previous.enumerated()), id: \.offset) { _, t in miniCard(t, highlight: false, label: "前の工程") }
                miniCard(link.task, highlight: true, label: "この決裁の工程")
                ForEach(Array(link.next.enumerated()), id: \.offset) { _, t in miniCard(t, highlight: false, label: "次の工程") }
                if decision.isOpen {
                    selectable(String(localized: "答えると、「\(link.task.title)」が済みになり、\(nextLine(link))答えで決まらない時は、新しい決裁が工程に差し込まれます。"), 13, color: LatticePalette.ink)
                }
                if let card = link.task.cardId {
                    Button { openChart(link, card) } label: { Label("工程表の工程を開く", systemImage: "arrow.up.right.square") }
                        .buttonStyle(.bordered).accessibilityIdentifier("approval-open-chart")
                }
            } else if decision.origin.isExternal {
                VStack(alignment: .leading, spacing: 6) {
                    selectable(String(localized: "つながっていません。この決裁は、BellTeamの外から届きました。工程は作りません。"), 13, .semibold)
                    selectable(String(localized: "答えは、出したAI（\(decision.addressee)）へそのまま届きます。BellTeamの工程には何も起こりません。"), 12.5)
                }
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(LatticePalette.line, style: StrokeStyle(lineWidth: 1.2, dash: [5, 4])))
            } else {
                selectable(decision.linkNote, 13)
                    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(LatticePalette.line, style: StrokeStyle(lineWidth: 1.2, dash: [5, 4])))
            }
        }
        .accessibilityIdentifier("approval-chain")
    }

    private func nextLine(_ link: ApprovalLink) -> String {
        guard let next = link.next.first else { return "" }
        return String(localized: "「\(next.title)」へ進めます。")
    }

    private func miniCard(_ task: ApprovalLinkTask, highlight: Bool, label: LocalizedStringKey) -> some View {
        let words = ["done": String(localized: "済み"), "ready": String(localized: "着手可"), "in-progress": String(localized: "作業中"), "blocked": String(localized: "止まり"), "pending": String(localized: "待ち"), "retired": String(localized: "取り下げ")]
        return VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.system(size: 10.5, weight: .semibold)).foregroundStyle(LatticePalette.muted)
            selectable(task.title, 13.5, .semibold, color: LatticePalette.ink, lines: 2)
            Text(words[task.state] ?? String(localized: "その他")).font(.system(size: 11.5)).foregroundStyle(LatticePalette.muted)
        }
        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .background(LatticePalette.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(highlight ? BellTheme.violet : LatticePalette.line, lineWidth: highlight ? 2 : 1))
        .accessibilityElement(children: .combine)
    }
}

// MARK: Gates after the join (child-join.md: notEntitled and updateRequired; the join states are ChildJoinView's)

private struct ApprovalGateView: View {
    @ObservedObject var model: ApprovalsModel

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: "lock").font(.system(size: 34)).foregroundStyle(LatticePalette.muted)
            Text(verbatim: model.gate == .updateRequired ? ApprovalBoxWords.updateRequired : model.gate == .adding ? ApprovalBoxWords.adding : ApprovalBoxWords.notEntitled)
                .font(.system(size: 14.5)).foregroundStyle(LatticePalette.ink).multilineTextAlignment(.center).frame(maxWidth: 420)
            Button(model.gate == .updateRequired ? ApprovalBoxWords.retryNow : ApprovalBoxWords.checkAgain) { model.link.retryNow() }.buttonStyle(.bordered)
        }
        .padding(28).frame(maxWidth: .infinity, maxHeight: .infinity)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approvals-gate")
    }
}
