import SwiftUI

struct HomeView: View {
    @EnvironmentObject private var store: AppStore
    @State private var search = ""
    @State private var addingBot = false
    @State private var addingRoom = false
    @AppStorage(HomeSection.rooms.storageKey) private var roomsExpanded = true
    @AppStorage(HomeSection.members.storageKey) private var membersExpanded = true

    private var bots: [Bot] {
        let filtered = store.bots.filter { search.isEmpty || $0.displayName.localizedCaseInsensitiveContains(search) }
        return recentFirst(filtered) { $0.recent?.at }.pinnedFirst()
    }

    private var rooms: [Room] {
        let filtered = store.rooms.filter { search.isEmpty || $0.name.localizedCaseInsensitiveContains(search) }
        return recentFirst(filtered) { $0.recent?.at }.pinnedFirst()
    }

    private func recentFirst<Item>(_ items: [Item], at: (Item) -> String?) -> [Item] {
        let dated: [(offset: Int, item: Item, date: Date)] = items.enumerated().map { pair in
            let date = at(pair.element).flatMap { BellDate.parse($0) } ?? .distantPast
            return (pair.offset, pair.element, date)
        }
        let sorted = dated.sorted { left, right in
            left.date == right.date ? left.offset < right.offset : left.date > right.date
        }
        return sorted.map { $0.item }
    }

    var body: some View {
        let visibleBots = bots
        let visibleRooms = rooms
        NavigationStack(path: $store.chatPath) {
            ZStack {
                BellBackground()
                ScrollView {
                    VStack(alignment: .leading, spacing: 28) {
                        header
                        introduction
                        searchField
                        ApprovalsEntryRow(model: store.approvals) { store.approvalsScreenOpen = true }
                        if !visibleRooms.isEmpty { roomsSection(visibleRooms) }
                        botsSection(visibleBots)
                        Text("あなたとチームの会話は、ここに集まります。")
                            .font(.footnote)
                            .foregroundStyle(BellTheme.muted)
                            .frame(maxWidth: .infinity)
                            .padding(.vertical, 18)
                    }
                    .padding(.horizontal, 22)
                    .padding(.top, 18)
                    .padding(.bottom, 24)
                }
                .refreshable { await store.refreshFromView(origin: .homePull) }
            }
            .navigationDestination(for: ChatTarget.self) { target in
                ConversationView(target: target)
            }
            .navigationDestination(isPresented: $store.approvalsScreenOpen) { ApprovalsHomeView() }
            .toolbar(.hidden, for: .navigationBar)
            .sheet(isPresented: $addingBot) { BotEditor(initial: nil).environmentObject(store) }
            .sheet(isPresented: $addingRoom) { RoomEditor(initial: nil).environmentObject(store) }
            .pinErrorAlert(store)
        }
    }

    private var searchField: some View {
        HStack(spacing: 11) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(BellTheme.muted)
            TextField("メンバーとルームを探す", text: $search, prompt: BellTheme.prompt("メンバーとルームを探す"))
                .font(.system(size: 15))
                .textInputAutocapitalization(.never)
            if !search.isEmpty {
                Button { search = "" } label: { Image(systemName: "xmark.circle.fill") }
                    .buttonStyle(.plain)
                    .foregroundStyle(BellTheme.muted)
                    .accessibilityLabel("検索を消去")
            }
        }
        .padding(.horizontal, 17)
        .frame(height: 50)
        .bellCard()
    }

    private var header: some View {
        HStack {
            HStack(spacing: 10) {
                Image("BellAppIcon").resizable().scaledToFit().frame(width: 36, height: 36)
                    .clipShape(RoundedRectangle(cornerRadius: 8.1, style: .continuous)).accessibilityHidden(true)
                Text("BellTeam")
                    .font(.system(size: 23, weight: .bold, design: .rounded))
                    .tracking(-0.7)
                    .foregroundStyle(BellTheme.ink)
                UpdateBadge(updates: store.updates) { store.updatePresented = true }
            }
            Spacer()
            Menu {
                Button("メンバーを追加", systemImage: "person.badge.plus") { addingBot = true }
                Button("ルームを作る", systemImage: "person.3.fill") { addingRoom = true }
            } label: {
                Image(systemName: "plus")
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(BellTheme.violet)
                    .frame(width: 38, height: 38)
                    .background(.white, in: RoundedRectangle(cornerRadius: 12))
            }
            .accessibilityLabel("メンバーまたはルームを追加")
            AvatarView(name: store.owner?.name ?? String(localized: "あなた"), avatar: store.owner?.avatar ?? "", color: BellTheme.violet, size: 38)
        }
    }

    private var introduction: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("おかえりなさい、\(store.owner?.name ?? "あなた")")
                .font(.system(size: 31, weight: .bold, design: .rounded))
                .tracking(-1.1)
                .foregroundStyle(BellTheme.ink)
                .minimumScaleFactor(0.8)
                .lineLimit(2)
            Text("今日は誰と話しますか？")
                .font(.system(size: 16))
                .foregroundStyle(BellTheme.muted)
            HStack(spacing: 8) {
                Circle().fill(BellTheme.mint).frame(width: 8, height: 8)
                Text("\(store.bots.filter(\.online).count) 人がオンライン")
                Text("·")
                Text("\(store.rooms.count) ルーム")
            }
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(BellTheme.muted)
            .padding(.top, 5)
        }
    }

    private func roomsSection(_ rooms: [Room]) -> some View {
        DisclosureGroup(isExpanded: $roomsExpanded) {
            LazyVStack(spacing: 10) {
                ForEach(rooms) { room in
                    NavigationLink(value: ChatTarget.room(room.id)) {
                        RoomRow(room: room)
                    }
                    .buttonStyle(.plain)
                    .roomPinMenu(room)
                }
            }
        } label: {
            sectionTitle("ルーム", symbol: "person.3.sequence.fill", count: rooms.count)
        }
        .disclosureGroupStyle(HomeDisclosureStyle())
    }

    private func botsSection(_ bots: [Bot]) -> some View {
        DisclosureGroup(isExpanded: $membersExpanded) {
            if bots.isEmpty {
                ContentUnavailableView("メンバーが見つかりません", systemImage: "person.crop.circle.badge.questionmark")
                    .frame(maxWidth: .infinity)
                    .bellCard()
            } else {
                LazyVStack(spacing: 10) {
                    ForEach(bots) { bot in
                        NavigationLink(value: ChatTarget.bot(bot.id)) {
                            BotRow(bot: bot, working: bot.isWorking, approvalPending: store.seatApprovalBots.contains(bot.id))
                        }
                        .buttonStyle(.plain)
                        .botPinMenu(bot)
                    }
                }
            }
        } label: {
            sectionTitle("メンバー", symbol: "bubble.left.and.text.bubble.right.fill", count: bots.count,
                         pendingApproval: !membersExpanded && bots.contains { store.seatApprovalBots.contains($0.id) })
        }
        .disclosureGroupStyle(HomeDisclosureStyle())
    }

    private func sectionTitle(_ title: LocalizedStringKey, symbol: String, count: Int, pendingApproval: Bool = false) -> some View {
        HStack(spacing: 8) {
            Image(systemName: symbol)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(BellTheme.violet)
            Text(title)
                .font(.system(size: 20, weight: .bold, design: .rounded))
                .foregroundStyle(BellTheme.ink)
            Spacer()
            if pendingApproval { SeatApprovalBadge() }
            Text("\(count)").font(.system(size: 15, weight: .semibold)).foregroundStyle(BellTheme.muted)
        }
    }
}

/// Which home lists fold; each is kept per device and open by default.
enum HomeSection: String {
    case rooms, members
    var storageKey: String { "bellteam.home.\(rawValue).expanded" }
}

/// A folding home list: the header (chevron at its end) stays, the rows show only while open. VoiceOver hears the open state.
struct HomeDisclosureStyle: DisclosureGroupStyle {
    var spacing: CGFloat = 15

    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: spacing) {
            Button { configuration.isExpanded.toggle() } label: {
                HStack(spacing: 8) {
                    configuration.label
                    Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(BellTheme.muted)
                        .rotationEffect(.degrees(configuration.isExpanded ? 90 : 0)).accessibilityHidden(true)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(.isHeader)
            .accessibilityValue(configuration.isExpanded ? Text("開いています") : Text("閉じています"))
            if configuration.isExpanded { configuration.content }
        }
    }
}

/// Section header with the disclosure chevron, for sections whose rows must stay direct children of a LazyVStack.
struct HomeSectionHeader<Label: View>: View {
    @Binding var expanded: Bool
    @ViewBuilder var label: Label

    var body: some View {
        Button { expanded.toggle() } label: {
            HStack(spacing: 8) {
                label
                Image(systemName: "chevron.right").font(.system(size: 12, weight: .semibold)).foregroundStyle(BellTheme.muted)
                    .rotationEffect(.degrees(expanded ? 90 : 0)).accessibilityHidden(true)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(.isHeader)
        .accessibilityValue(expanded ? Text("開いています") : Text("閉じています"))
    }
}

/// a480: the pin glyph on a pinned member's or room's row.
struct PinMark: View {
    var body: some View {
        Image(systemName: "pin.fill").font(.system(size: 11, weight: .semibold)).foregroundStyle(BellTheme.violet)
            .accessibilityLabel("ピン留め中")
    }
}

extension View {
    /// a480: long-press / right-click a member row to pin or unpin it; a failure shows in an alert.
    func botPinMenu(_ bot: Bot) -> some View { modifier(BotPinMenu(bot: bot)) }
    /// The same on a room row; nothing is offered by a server without room pins.
    func roomPinMenu(_ room: Room) -> some View { modifier(RoomPinMenu(room: room)) }
    func pinErrorAlert(_ store: AppStore) -> some View {
        alert("ピン留めを変えられませんでした", isPresented: Binding(get: { store.pinError != nil }, set: { if !$0 { store.pinError = nil } })) {
            Button("閉じる") { store.pinError = nil }
        } message: { Text(store.pinError ?? "") }
    }
}

private struct BotPinMenu: ViewModifier {
    let bot: Bot
    @EnvironmentObject private var store: AppStore

    func body(content: Content) -> some View {
        content.contextMenu {
            PinButton(pinned: bot.isPinned) { await store.setPinned(bot, !bot.isPinned) }
        }
    }
}

private struct RoomPinMenu: ViewModifier {
    let room: Room
    @EnvironmentObject private var store: AppStore

    func body(content: Content) -> some View {
        content.contextMenu {
            if room.pinned != nil {
                PinButton(pinned: room.isPinned) { await store.setPinned(room, !room.isPinned) }
            }
        }
    }
}

private struct PinButton: View {
    let pinned: Bool
    let toggle: () async -> Void

    var body: some View {
        Button(pinned ? "ピン留めを外す" : "ピン留めする", systemImage: pinned ? "pin.slash" : "pin") {
            Task { await toggle() }
        }
    }
}

struct BotRow: View {
    let bot: Bot
    let working: Bool
    var approvalPending = false

    static let avatarSize: CGFloat = 57
    static let horizontalPadding: CGFloat = 11
    static let spacing: CGFloat = 11
    static let summaryFontSize: CGFloat = 11.5

    var body: some View {
        // Card size is set by the 57pt avatar; the summary gets 2 lines through text layout only (11.5pt, tight spacing, chevron moved to the name row).
        HomeRow(name: bot.displayName, at: bot.recent?.at, cloneTotal: CloneCount.total(bot.activeCloneCount)) {
            AvatarView(name: bot.name, avatar: bot.avatar, color: AvatarTone.accent(for: bot), size: Self.avatarSize)
                .overlay(alignment: .bottomTrailing) {
                    BotPresenceDot(online: bot.online, working: working, size: 13)
                        .offset(x: 2, y: 2)
                }
        } marks: {
            if bot.fastMode { BotFastModeBadge() }
            if bot.isPinned { PinMark() }
            if approvalPending { SeatApprovalBadge() }
        } detail: {
            Text(CurrentWork.label(bot.currentWork))
                .font(.system(size: Self.summaryFontSize))
                .foregroundStyle(BellTheme.muted)
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
            if let line = bot.seatLaunch?.line { SeatLaunchLine(text: line, size: Self.summaryFontSize) }
            if let line = bot.limitWait?.line { SeatLaunchLine(text: line, size: Self.summaryFontSize, color: BellTheme.warning, identifier: "limit-wait-line") }
        }
    }
}

struct RoomRow: View {
    let room: Room
    @EnvironmentObject private var store: AppStore

    var body: some View {
        HomeRow(name: room.name, at: room.recent?.at) {
            AvatarView(name: room.name, avatar: room.displayAvatar(bots: store.bots), color: BellTheme.violet, size: BotRow.avatarSize, isRoom: true)
                .overlay(alignment: .bottomTrailing) {
                    let presence = room.presence(bots: store.bots)
                    BotPresenceDot(online: presence.online, working: presence.working, size: 13)
                        .offset(x: 2, y: 2)
                }
        } marks: {
            if room.isPinned { PinMark() }
        } detail: {
            Text(room.listSubtitle)
                .font(.system(size: BotRow.summaryFontSize))
                .foregroundStyle(BellTheme.muted)
                .lineLimit(1)
        }
    }
}

/// The home list row shared by members and rooms.
private struct HomeRow<Avatar: View, Marks: View, Detail: View>: View {
    let name: String
    let at: String?
    var cloneTotal: Int? = nil
    @ViewBuilder let avatar: Avatar
    @ViewBuilder let marks: Marks
    @ViewBuilder let detail: Detail

    var body: some View {
        HStack(spacing: BotRow.spacing) {
            avatar
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 4) {
                    if let cloneTotal { CloneCountBadge(total: cloneTotal) }
                    Text(name)
                        .font(.system(size: 17, weight: .semibold, design: .rounded))
                        .foregroundStyle(BellTheme.ink)
                        .lineLimit(1)
                    marks
                    Spacer(minLength: 4)
                    Text(BellDate.short(at))
                        .font(.system(size: 12))
                        .foregroundStyle(BellTheme.muted)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundStyle(BellTheme.line)
                }
                detail
            }
        }
        .padding(.horizontal, BotRow.horizontalPadding)
        .padding(.vertical, 15)
        .bellCard()
    }
}
