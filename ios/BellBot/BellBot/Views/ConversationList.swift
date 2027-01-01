import SwiftUI
import UIKit

enum ConversationRow: Hashable {
    case message(String)
    case queue
}

/// 行の見た目に効く、本文以外の素材。これが変わった時だけ、本文の変わらない可視行も作り直す。
struct ConversationRowContext: Hashable {
    let id: String
    let name: String
    let color: String
    let avatar: String

    init(_ bot: Bot) {
        id = bot.id
        name = bot.displayName
        color = bot.color
        // 画像本体の比較は重いので版で比べる。版を持たない旧サーバーだけ本体で比べる。
        avatar = bot.avatarVersion ?? bot.avatar
    }
}

/// 引用の元へ移る依頼。revisionが変わった時だけ動き、行がまだ入っていなければ入った後に動く。
struct ConversationJump: Equatable {
    let id: String?
    let revision: Int
    /// 部分を引用した返信は本文の該当部分を光らせるので、吹き出し全体は光らせない。
    var flashesBubble = true
}

/// 会話を開いた時の見せ方。比較のための切替で、決まったら片方だけ残す。
enum ConversationOpening: String, CaseIterable {
    case rise, fade
    static let storageKey = "conversationOpening"
}

/// The log is a flipped list ordered newest first (conversation.md "Log layout and reading position").
/// Layout y = 0 is the newest edge, so an older page is appended far away and never moves the offset.
/// `contentOffset` alone holds the reading position; "following" is derived from it, never stored.
struct ConversationList<RowContent: View>: UIViewRepresentable {
    let messages: [TimelineMessage]
    /// `ConversationTimelineState.revision` of `messages`.
    let messagesRevision: UUID
    var isRoom = false
    let queue: [QueueItem]
    let rowContext: [ConversationRowContext]
    let hasMore: Bool
    let loading: Bool
    let loadingOlder: Bool
    let olderPagesRead: Int
    let bottomInset: CGFloat
    let opening: ConversationOpening
    let scrollToBottomRevision: Int
    let jump: ConversationJump
    let onLoadOlder: () -> Void
    let onRefresh: () async -> Void
    let onAtBottomChange: (Bool) -> Void
    @ViewBuilder let content: (ConversationRow) -> RowContent

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> ConversationListView {
        let layout = NewestFirstLayout()
        let view = ConversationCollectionView(frame: .zero, collectionViewLayout: layout)
        // Flipped list: each cell is flipped back by its layout attributes.
        view.transform = NewestFirstLayout.flip
        view.register(ConversationCell.self, forCellWithReuseIdentifier: "row")
        view.backgroundColor = .clear
        view.keyboardDismissMode = .interactive
        view.selfSizingInvalidation = .enabled
        view.isPrefetchingEnabled = false
        view.alwaysBounceVertical = true
        // A status-bar tap would scroll to the newest edge.
        view.scrollsToTop = false
        view.accessibilityIdentifier = "conversation-messages"
        // 最初の配置が終わるまで見せない。見せる時に選んだ開き方で必ず入る。
        view.alpha = 0
        context.coordinator.attach(view, layout: layout)
        return ConversationListView(list: view)
    }

    func updateUIView(_ host: ConversationListView, context: Context) {
        // Before anything lays the list out: the host's own pass may not have run yet.
        host.fitList()
        let view = host.list
        let coordinator = context.coordinator
        coordinator.content = content
        coordinator.isRoom = isRoom
        coordinator.onLoadOlder = onLoadOlder
        coordinator.onRefresh = onRefresh
        coordinator.onAtBottomChange = onAtBottomChange
        coordinator.opening = opening
        coordinator.hasMore = hasMore
        // 初回取得が終わったら、先読みの判定をやり直してよい。読み足しは行が入った時とスクロールの動きでやり直す。失敗では繰り返さない。
        if coordinator.loading && !loading { coordinator.prefetchRequested = false }
        coordinator.loading = loading
        coordinator.loadingOlder = loadingOlder
        // 頁が読めたら、描かれた量が足りるか判定をやり直す。畳まれた行ばかりの頁は並びを変えずに先頭の畳んだ行へ束ねられ、行が増えない。
        if coordinator.olderPagesRead != olderPagesRead {
            coordinator.olderPagesRead = olderPagesRead
            coordinator.prefetchRequested = false
        }
        // Flipped: the content inset's top is the visual bottom.
        if view.contentInset.top != bottomInset { view.contentInset.top = bottomInset }
        coordinator.present(messages: messages, revision: messagesRevision, queue: queue, rowContext: rowContext,
                            environment: context.environment)
        coordinator.prefetchIfLow(moving: view.isDragging || view.isDecelerating)
        if coordinator.scrollToBottomRevision != scrollToBottomRevision {
            coordinator.scrollToBottomRevision = scrollToBottomRevision
            coordinator.scrollToBottom()
        }
        coordinator.requestJump(jump)
    }

    final class Coordinator: NSObject, UICollectionViewDelegate {
        var content: ((ConversationRow) -> RowContent)?
        var onLoadOlder: (() -> Void)?
        var onRefresh: (() async -> Void)?
        var onAtBottomChange: ((Bool) -> Void)?
        var opening = ConversationOpening.rise
        var hasMore = false
        var loading = false
        var loadingOlder = false
        var scrollToBottomRevision = 0
        private var jumpRevision = 0
        private let jump = StateMachineRunner("quote-jump.machine.json")
        private var requestedJump: String?
        private var pendingFlash = true
        private weak var view: ConversationCollectionView?
        private weak var layout: NewestFirstLayout?
        private var dataSource: UICollectionViewDiffableDataSource<Int, ConversationRow>?
        private var messagesByID: [String: TimelineMessage] = [:]
        private var queue: [QueueItem] = []
        private var rowContext: [ConversationRowContext] = []
        private var lastOffset: CGFloat = 0
        var prefetchRequested = false
        var olderPagesRead = 0
        private var scrollSpeed: CGFloat = 0
        private var lastScrollTime: CFTimeInterval = 0
        private var atBottom = true
        /// The row an animated quote jump is heading for.
        private var jumpingTo: ConversationRow? { jump.isIn("motion.jumping") ? jumpTarget : nil }
        private var jumpTarget: ConversationRow?
        private var refreshing = false
        private let spinner = UIActivityIndicatorView(style: .medium)
        private var prepared: Set<String> = []
        var isRoom = false
        private var preparing = false
        private var latest: (messages: [TimelineMessage], revision: UUID, queue: [QueueItem],
                             rowContext: [ConversationRowContext])?
        /// What `apply` last took; with `queue` and `rowContext` it says whether a pass brings anything new.
        private var applied: (revision: UUID, isRoom: Bool)?
        #if targetEnvironment(macCatalyst)
        private var wheel: WheelScrollSmoother?
        #endif

        func attach(_ view: ConversationCollectionView, layout: NewestFirstLayout) {
            self.view = view
            self.layout = layout
            view.delegate = self
            view.addSubview(spinner)
            let source = UICollectionViewDiffableDataSource<Int, ConversationRow>(collectionView: view) { [weak self] view, indexPath, row in
                let cell = view.dequeueReusableCell(withReuseIdentifier: "row", for: indexPath) as! ConversationCell
                cell.row = row
                self?.configure(cell, row: row)
                return cell
            }
            dataSource = source
            layout.rowAt = { [weak source] in source?.itemIdentifier(for: $0) }
            layout.holdsAnchor = { [weak view] in view.map { !$0.isFollowing } ?? false }
            layout.onAdjust = { [weak self] in self?.lastOffset += $0 }
            view.isMoving = { [weak self] in
                guard let self, let view = self.view else { return false }
                return view.isTracking || view.isDragging || view.isDecelerating || jumpingTo != nil || wheelActive
            }
            view.onLayout = { [weak self] in
                guard let self, let view = self.view else { return }
                spinner.center = CGPoint(x: view.bounds.midX, y: view.contentSize.height + 22)
                report()
                prefetchIfLow()
            }
            view.onReveal = { [weak self] in self?.reveal() }
            #if targetEnvironment(macCatalyst)
            wheel = WheelScrollSmoother(scrollView: view, onStart: { [weak self] in self?.gestureBegan() },
                                        onStop: { [weak self] in self?.report() })
            #endif
        }

        private var wheelActive: Bool {
            #if targetEnvironment(macCatalyst)
            return wheel?.isActive == true
            #else
            return false
            #endif
        }

        private func configure(_ cell: ConversationCell, row: ConversationRow) {
            guard let content else { return }
            cell.contentConfiguration = UIHostingConfiguration { content(row) }
                .margins(.vertical, 0)
                .margins(.horizontal, cell.traitCollection.horizontalSizeClass == .compact ? 9 : 18)
                .background(.clear)
            cell.backgroundConfiguration = .clear()
        }

        /// 本文の素材が揃ってから行を入れる。組み立て中に届いた更新は、最新の状態だけを次に渡す。
        /// `revision` names the content of `messages`. A pass with the revision, `isRoom`, the queue and the members as last applied reads no row.
        func present(messages: [TimelineMessage], revision: UUID, queue: [QueueItem],
                     rowContext: [ConversationRowContext], environment: EnvironmentValues) {
            latest = (messages, revision, queue, rowContext)
            guard !preparing else { return }
            if applied?.revision == revision, applied?.isRoom == isRoom, self.queue == queue, self.rowContext == rowContext { return }
            let sources = Array(Set(messages.flatMap { $0.bodySources(isRoom: isRoom) }).subtracting(prepared))
            if sources.isEmpty {
                apply(messages: messages, revision: revision, queue: queue, rowContext: rowContext)
                return
            }
            preparing = true
            Task { @MainActor [weak self] in
                await MessageText.prerender(sources, environment: environment)
                guard let self else { return }
                preparing = false
                prepared.formUnion(sources)
                if let latest {
                    present(messages: latest.messages, revision: latest.revision, queue: latest.queue,
                            rowContext: latest.rowContext, environment: environment)
                }
            }
        }

        /// 作り直すのは中身の変わった行だけ。読んでいる時は、残る行のうち最新の端に一番近い行の見た目の上端を同じ画面の線に保つ。
        private func apply(messages: [TimelineMessage], revision: UUID, queue: [QueueItem],
                           rowContext: [ConversationRowContext]) {
            guard let view, let layout, let dataSource else { return }
            applied = (revision, isRoom)
            // Newest first: queue, then messages from the newest.
            let rows: [ConversationRow] = (queue.isEmpty ? [] : [.queue]) + messages.reversed().map { .message($0.id) }
            // 行が変わらない・束ねられるだけの更新でも、描かれた量を見て先読みを続けるかを必ず判定する。
            defer { DispatchQueue.main.async { [weak self] in self?.prefetchIfLow() } }
            let previous = dataSource.snapshot().itemIdentifiers
            let updated = Dictionary(messages.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            var changed = Set<ConversationRow>()
            if self.rowContext != rowContext {
                changed.formUnion(view.indexPathsForVisibleItems.compactMap { dataSource.itemIdentifier(for: $0) })
            }
            for message in messages where messagesByID[message.id] != nil && messagesByID[message.id] != message {
                changed.insert(.message(message.id))
            }
            if self.queue != queue { changed.insert(.queue) }
            changed.formIntersection(previous)
            changed.formIntersection(rows)
            // 行も中身も変わらない親の更新では触らない。
            if rows == previous && changed.isEmpty { return }
            var snapshot = NSDiffableDataSourceSnapshot<Int, ConversationRow>()
            snapshot.appendSections([0])
            snapshot.appendItems(rows)
            snapshot.reconfigureItems(Array(changed))
            messagesByID = updated
            self.queue = queue
            self.rowContext = rowContext
            let held = Set(previous)
            // 前の行と一つも重ならない（開き直した間に頁より多く進み、控えの頁が丸ごと入れ替わった）時は、別の内容として最新の端から出し直す。
            if previous.isEmpty || !rows.contains(where: { $0 != .queue && held.contains($0) }) {
                jump.take("ENDED")
                UIView.performWithoutAnimation {
                    dataSource.applySnapshotUsingReloadData(snapshot)
                    view.layoutIfNeeded()
                    view.showNewest()
                }
            } else {
                let following = view.isFollowing
                let kept = Set(rows)
                // The newest visible message row that survives; its visual top edge is the layout's maxY.
                let anchor: (row: ConversationRow, maxY: CGFloat)? = following ? nil : {
                    for index in layout.geometry.firstIndex(endingAfter: view.newestVisibleY)..<previous.count
                    where previous[index] != .queue && kept.contains(previous[index]) {
                        return (previous[index], layout.geometry.maxY(index))
                    }
                    return nil
                }()
                let entering = Self.entering(rows: rows, previous: previous, messages: updated)
                UIView.performWithoutAnimation {
                    // Rows measured while the update runs must not move the offset; the anchor delta below covers them.
                    layout.updating = true
                    dataSource.apply(snapshot, animatingDifferences: false)
                    view.layoutIfNeeded()
                    layout.updating = false
                    if following {
                        view.showNewest()
                    } else if let anchor, let index = rows.firstIndex(of: anchor.row) {
                        layout.shift(by: layout.geometry.maxY(index) - anchor.maxY)
                        view.layoutIfNeeded()
                    }
                }
                if view.revealed {
                    for row in entering {
                        if let path = dataSource.indexPath(for: row), let cell = view.cellForItem(at: path) { enter(cell) }
                    }
                }
                if let jumpingTo { scroll(to: jumpingTo) }
            }
            report()
            performPendingJump()
        }

        /// Rows that get the entrance effect: new ones ahead of every row already shown. A sent row swapping its
        /// pending id for the server's is the same bubble, so outgoing rows do not count while a pending one leaves.
        static func entering(rows: [ConversationRow], previous: [ConversationRow],
                             messages: [String: TimelineMessage]) -> [ConversationRow] {
            let held = Set(previous), kept = Set(rows)
            guard let boundary = rows.firstIndex(where: { $0 != .queue && held.contains($0) }) else { return [] }
            let reconciled = previous.contains { row in
                if case .message(let id) = row { return id.hasPrefix("local-pending-") && !kept.contains(row) }
                return false
            }
            return rows[..<boundary].filter { row in
                guard !held.contains(row) else { return false }
                if reconciled, case .message(let id) = row, messages[id]?.isOutgoing == true { return false }
                return true
            }
        }

        func requestJump(_ request: ConversationJump) {
            if request.revision != jumpRevision {
                jumpRevision = request.revision
                requestedJump = request.id
                pendingFlash = request.flashesBubble
                jump.take("REQUESTED")
            }
            performPendingJump()
        }

        /// 行が入っていれば中央へ移し、少し光らせる。
        private func performPendingJump() {
            guard jump.isIn("request.waiting"), let id = requestedJump, dataSource?.indexPath(for: .message(id)) != nil else { return }
            jump.take("FOUND")
            #if targetEnvironment(macCatalyst)
            wheel?.stop()
            #endif
            scroll(to: .message(id))
            let flashes = pendingFlash
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.reveal(.message(id), flash: flashes) }
        }

        private func centeredOffset(_ row: ConversationRow) -> CGFloat? {
            guard let view, let layout, let path = dataSource?.indexPath(for: row),
                  let frame = layout.layoutAttributesForItem(at: path)?.frame else { return nil }
            let inset = view.adjustedContentInset
            return view.clamped(frame.midY - (view.bounds.height - inset.top - inset.bottom) / 2 - inset.top)
        }

        private func scroll(to row: ConversationRow) {
            guard let view, let y = centeredOffset(row) else { jump.take("ENDED"); return }
            // UIKit reports no end of an animation that does not move.
            guard abs(y - view.contentOffset.y) > 0.5 else {
                jump.take("ENDED")
                report()
                return
            }
            jumpTarget = row
            jump.take("STARTED")
            view.setContentOffset(CGPoint(x: view.contentOffset.x, y: y), animated: true)
        }

        func scrollViewDidEndScrollingAnimation(_ scrollView: UIScrollView) {
            guard let view, let row = jumpingTo else { return }
            // Rows measured on the way moved the target; land on it before the jump ends.
            if let y = centeredOffset(row), abs(y - view.contentOffset.y) > 0.5 {
                view.contentOffset.y = y
                view.layoutIfNeeded()
                if let y = centeredOffset(row) { view.contentOffset.y = y }
            }
            jump.take("ENDED")
            report()
        }

        /// 元の行を作り直して（本文の該当部分の強調はここで入る）、必要なら吹き出し全体を光らせる。
        private func reveal(_ row: ConversationRow, flash flashes: Bool) {
            guard let view, let indexPath = dataSource?.indexPath(for: row),
                  let cell = view.cellForItem(at: indexPath) as? ConversationCell else { return }
            configure(cell, row: row)
            guard flashes else { return }
            let mark = cell.contentView
            mark.layer.cornerRadius = 14
            mark.backgroundColor = UIColor(BellTheme.violet).withAlphaComponent(0.22)
            UIView.animate(withDuration: 1.2, delay: 0.6, options: .curveEaseOut) {
                mark.backgroundColor = .clear
            }
        }

        /// 利用者の操作（送信・最新へ）で最新の端へ一度に移る。動きは止まる。
        func scrollToBottom() {
            guard let view else { return }
            #if targetEnvironment(macCatalyst)
            wheel?.stop()
            #endif
            jump.take("ENDED")
            view.setContentOffset(CGPoint(x: view.contentOffset.x, y: view.minOffset), animated: false)
            report()
        }

        /// 最初の配置の直後に、選んだ開き方で見せる。1回だけ。
        /// 位置と透明度はレイアウトがセルへ当て直すため、動きはセルの中身（contentView）に付ける。
        private func reveal() {
            guard let view else { return }
            switch opening {
            case .fade:
                UIView.animate(withDuration: 0.25) { view.alpha = 1 }
            case .rise:
                let cells = view.indexPathsForVisibleItems.sorted { $0.item < $1.item }.compactMap { view.cellForItem(at: $0) }
                for cell in cells {
                    cell.contentView.alpha = 0
                    cell.contentView.transform = CGAffineTransform(translationX: 0, y: 24)
                }
                view.alpha = 1
                for (order, cell) in cells.enumerated() {
                    UIView.animate(withDuration: 0.28, delay: 0.035 * Double(order), options: .curveEaseOut) {
                        cell.contentView.alpha = 1
                        cell.contentView.transform = .identity
                    }
                }
            }
        }

        /// 最新の端に届いた新しい行にだけ付ける動き。過去の行が画面に入っても動かさない。
        /// The cell and the list are both flipped, so the content view's coordinates are the screen's.
        private func enter(_ cell: UICollectionViewCell) {
            switch opening {
            case .fade:
                cell.contentView.alpha = 0
                UIView.animate(withDuration: 0.22) { cell.contentView.alpha = 1 }
            case .rise:
                cell.contentView.alpha = 0
                cell.contentView.transform = CGAffineTransform(translationX: 0, y: 16)
                UIView.animate(withDuration: 0.22, delay: 0, options: .curveEaseOut) {
                    cell.contentView.alpha = 1
                    cell.contentView.transform = .identity
                }
            }
        }

        /// Pulling past the far end (the top of the history) refreshes, once nothing older is left to read.
        private func refreshIfPulled() {
            guard let view, view.isDragging, !refreshing, !hasMore, !loading, !loadingOlder,
                  view.contentOffset.y - view.maxOffset > 60 else { return }
            refreshing = true
            spinner.startAnimating()
            view.contentInset.bottom = 44
            Task { @MainActor [weak self] in
                await self?.onRefresh?()
                guard let self else { return }
                refreshing = false
                spinner.stopAnimating()
                self.view?.contentInset.bottom = 0
            }
        }

        /// 末尾にいる（最新の端から1pt以内）か。親の「最新へ」ボタンに使う。
        private func report() {
            guard let view else { return }
            let now = view.distanceFromNewest <= 1
            guard now != atBottom else { return }
            atBottom = now
            // 配置の途中で呼ばれるので、親の状態は次の周で変える。
            DispatchQueue.main.async { [onAtBottomChange] in onAtBottomChange?(now) }
        }

        /// 過去の頁を頼むのは二つの時だけ（オーナー 2026-11-21「過去の頁は上へスクロールした時だけ」）。
        /// 1. 利用者が動かしている間に、見ている行より上の描いた高さが max(1画面, 上向きの速度の2秒分) に満たなくなった時（machine-stream.md「History pages of a long stream」）。
        /// 2. 描いた中身が表示域に満たず、動かせない時（畳んだ行ばかりの頁。満たすまで読み続ける。「Fill rule」）。
        /// 頼むのは一度に一つ。失敗は利用者が次にスクロールを始めるまで繰り返さない。親が取得中の間、届いた行を組み立てている間は頼まない。
        func prefetchIfLow(moving: Bool = false) {
            guard let view, let layout, view.bounds.height > 0, hasMore, !loading, !loadingOlder, !preparing, !prefetchRequested else { return }
            if layout.geometry.rawHeight > view.bounds.height {
                guard moving, ConversationHistoryPage.needsOlder(pointsAbove: view.maxOffset - view.contentOffset.y,
                                                                viewHeight: view.bounds.height, upwardSpeed: scrollSpeed) else { return }
            }
            prefetchRequested = true
            // 親の更新中の配置から呼ばれ得るので、親の状態は次の周で変える。
            DispatchQueue.main.async { [onLoadOlder] in onLoadOlder?() }
        }

        // MARK: UICollectionViewDelegate

        func collectionView(_ collectionView: UICollectionView, shouldSelectItemAt indexPath: IndexPath) -> Bool { false }

        /// A new scroll by the user: it takes over a jump, and a failed older-page request may be asked again.
        private func gestureBegan() {
            jump.take("ENDED")
            prefetchRequested = false
        }

        func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
            gestureBegan()
            #if targetEnvironment(macCatalyst)
            wheel?.stop()
            #endif
        }

        func scrollViewDidScroll(_ scrollView: UIScrollView) {
            guard let view else { return }
            let delta = view.contentOffset.y - lastOffset
            lastOffset = view.contentOffset.y
            let now = CACurrentMediaTime()
            // 過去の方（このリストではoffsetが増える方）へ動いている時の速度だけを数える。
            scrollSpeed = delta > 0 && now - lastScrollTime < 0.5 && now > lastScrollTime ? delta / CGFloat(now - lastScrollTime) : 0
            lastScrollTime = now
            LayoutWatch.shared?.offset(view.contentOffset.y)
            report()
            refreshIfPulled()
            guard view.isDragging || view.isDecelerating || wheelActive else { return }
            prefetchIfLow(moving: true)
        }
    }
}

/// Row positions of the flipped list: index 0 is the newest row and y grows toward the past.
struct NewestFirstGeometry {
    static let spacing: CGFloat = 17
    /// Margin past the oldest row (the visual top).
    static let historyMargin: CGFloat = 20

    let origins: [CGFloat]
    let heights: [CGFloat]
    let rawHeight: CGFloat
    let contentHeight: CGFloat

    /// A list shorter than the view is pushed toward the far end, so a short conversation starts at the top.
    init(heights: [CGFloat] = [], available: CGFloat = 0) {
        var y: CGFloat = 0
        var origins = heights.map { height in
            defer { y += height + Self.spacing }
            return y
        }
        rawHeight = heights.isEmpty ? 0 : y - Self.spacing + Self.historyMargin
        let slack = max(0, available - rawHeight)
        if slack > 0 { origins = origins.map { $0 + slack } }
        self.origins = origins
        self.heights = heights
        contentHeight = max(rawHeight, available)
    }

    func maxY(_ index: Int) -> CGFloat { origins[index] + heights[index] }

    /// First (newest) row that ends beyond `y`; `count` when none does.
    func firstIndex(endingAfter y: CGFloat) -> Int {
        var low = 0, high = origins.count
        while low < high {
            let mid = (low + high) / 2
            if maxY(mid) > y { high = mid } else { low = mid + 1 }
        }
        return low
    }

    static func clamp(_ offset: CGFloat, contentHeight: CGFloat, viewHeight: CGFloat, inset: UIEdgeInsets) -> CGFloat {
        let lower = -inset.top
        return min(max(offset, lower), max(lower, contentHeight + inset.bottom - viewHeight))
    }
}

/// One column of self-sizing rows with heights cached by row id. Every offset correction goes through an
/// invalidation context, so offset and row heights change in one pass and coasting keeps its speed.
final class NewestFirstLayout: UICollectionViewLayout {
    static let flip = CGAffineTransform(scaleX: 1, y: -1)
    static let estimatedHeight: CGFloat = 120

    var rowAt: (IndexPath) -> ConversationRow? = { _ in nil }
    /// True while reading older rows or moving: rows on the newer side of the anchor must not push it.
    var holdsAnchor: () -> Bool = { false }
    var onAdjust: (CGFloat) -> Void = { _ in }
    /// A data update is running; its caller corrects the offset once.
    var updating = false
    private var heights: [ConversationRow: CGFloat] = [:]
    private var rows: [ConversationRow?] = []
    private(set) var geometry = NewestFirstGeometry()

    private var available: CGFloat {
        guard let view = collectionView else { return 0 }
        return max(0, view.bounds.height - view.adjustedContentInset.top - view.adjustedContentInset.bottom)
    }

    private func measure() {
        geometry = NewestFirstGeometry(heights: rows.map { row in row.flatMap { heights[$0] } ?? Self.estimatedHeight },
                                       available: available)
    }

    override func prepare() {
        super.prepare()
        let count = collectionView.map { $0.numberOfSections > 0 ? $0.numberOfItems(inSection: 0) : 0 } ?? 0
        rows = (0..<count).map { rowAt(IndexPath(item: $0, section: 0)) }
        measure()
    }

    override var collectionViewContentSize: CGSize {
        CGSize(width: collectionView?.bounds.width ?? 0, height: geometry.contentHeight)
    }

    override func layoutAttributesForItem(at indexPath: IndexPath) -> UICollectionViewLayoutAttributes? {
        guard indexPath.item < geometry.origins.count else { return nil }
        let attributes = UICollectionViewLayoutAttributes(forCellWith: indexPath)
        attributes.frame = CGRect(x: 0, y: geometry.origins[indexPath.item], width: collectionViewContentSize.width,
                                  height: geometry.heights[indexPath.item])
        attributes.transform = Self.flip
        return attributes
    }

    override func layoutAttributesForElements(in rect: CGRect) -> [UICollectionViewLayoutAttributes]? {
        var result: [UICollectionViewLayoutAttributes] = []
        var index = geometry.firstIndex(endingAfter: rect.minY)
        while index < geometry.origins.count, geometry.origins[index] < rect.maxY {
            if let attributes = layoutAttributesForItem(at: IndexPath(item: index, section: 0)) { result.append(attributes) }
            index += 1
        }
        return result
    }

    override func shouldInvalidateLayout(forPreferredLayoutAttributes preferred: UICollectionViewLayoutAttributes,
                                         withOriginalAttributes original: UICollectionViewLayoutAttributes) -> Bool {
        abs(preferred.size.height - original.size.height) > 0.5
    }

    override func invalidationContext(forPreferredLayoutAttributes preferred: UICollectionViewLayoutAttributes,
                                      withOriginalAttributes original: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutInvalidationContext {
        let context = super.invalidationContext(forPreferredLayoutAttributes: preferred, withOriginalAttributes: original)
        let index = original.indexPath.item
        guard let view = collectionView, index < rows.count, let row = rows[index] else { return context }
        // The anchor is read before the new height is applied: the newest row reaching into the visible area.
        let anchor = geometry.firstIndex(endingAfter: view.contentOffset.y + view.adjustedContentInset.top)
        let delta = preferred.size.height - geometry.heights[index]
        let oldHeight = geometry.contentHeight
        let adjusts = !updating && index <= anchor && holdsAnchor()
        heights[row] = preferred.size.height
        measure()
        context.contentSizeAdjustment = CGSize(width: 0, height: geometry.contentHeight - oldHeight)
        context.contentOffsetAdjustment = CGPoint(x: 0, y: adjusts ? delta : 0)
        if adjusts { onAdjust(delta) }
        return context
    }

    override func shouldInvalidateLayout(forBoundsChange newBounds: CGRect) -> Bool {
        newBounds.size != collectionView?.bounds.size
    }

    /// Keyboard, composer or window height: following stays on the newest edge; reading keeps its rows where they are.
    override func invalidationContext(forBoundsChange newBounds: CGRect) -> UICollectionViewLayoutInvalidationContext {
        let context = super.invalidationContext(forBoundsChange: newBounds)
        guard let view = collectionView, view.bounds.height > 0, newBounds.height != view.bounds.height, holdsAnchor() else { return context }
        let inset = view.adjustedContentInset
        let target = NewestFirstGeometry.clamp(view.contentOffset.y - (newBounds.height - view.bounds.height),
                                               contentHeight: max(geometry.rawHeight, newBounds.height - inset.top - inset.bottom),
                                               viewHeight: newBounds.height, inset: inset)
        context.contentOffsetAdjustment = CGPoint(x: 0, y: target - view.contentOffset.y)
        onAdjust(target - view.contentOffset.y)
        return context
    }

    /// Moves the offset together with a layout pass (the anchor adjustment of a data update).
    func shift(by delta: CGFloat) {
        guard abs(delta) > 0.01 else { return }
        let context = UICollectionViewLayoutInvalidationContext()
        context.contentOffsetAdjustment = CGPoint(x: 0, y: delta)
        onAdjust(delta)
        invalidateLayout(with: context)
    }
}

final class ConversationCell: UICollectionViewCell {
    var row: ConversationRow?

    override func apply(_ layoutAttributes: UICollectionViewLayoutAttributes) {
        super.apply(layoutAttributes)
        LayoutWatch.shared?.applied()
    }

    override func prepareForReuse() {
        super.prepareForReuse()
        contentView.layer.removeAllAnimations()
        contentView.alpha = 1
        contentView.transform = .identity
    }

    /// 幅はレイアウトが決め、高さだけを中身から測る。
    override func preferredLayoutAttributesFitting(_ layoutAttributes: UICollectionViewLayoutAttributes) -> UICollectionViewLayoutAttributes {
        LayoutWatch.shared?.measured()
        let attributes = layoutAttributes.copy() as! UICollectionViewLayoutAttributes
        let size = contentView.systemLayoutSizeFitting(
            CGSize(width: layoutAttributes.size.width, height: UIView.layoutFittingCompressedSize.height),
            withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel)
        attributes.size.height = ceil(size.height)
        return attributes
    }
}

/// SwiftUI sets the frame of this untransformed view; the flipped list inside only gets bounds and center,
/// because UIKit leaves `frame` undefined under a transform (conversation.md "List host").
final class ConversationListView: UIView {
    let list: ConversationCollectionView
    private weak var viewController: UIViewController?
    private weak var observedCoordinator: AnyObject?
    /// Weak: the completion closure holds each ticket, so a transition UIKit drops frees it.
    private let tickets = NSHashTable<LayoutWatch.TransitionTicket>.weakObjects()

    init(list: ConversationCollectionView) {
        self.list = list
        super.init(frame: .zero)
        autoresizesSubviews = false
        list.autoresizingMask = []
        addSubview(list)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    func fitList() {
        // The origin is the scroll position and stays.
        if list.bounds.size != bounds.size { list.bounds.size = bounds.size }
        let center = CGPoint(x: bounds.midX, y: bounds.midY)
        if list.center != center { list.center = center }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        fitList()
        observeTransition()
        LayoutWatch.shared?.hostPass(width: bounds.width, height: bounds.height)
        noteSurroundings()
    }

    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        observeTransition()
        noteSurroundings()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        viewController = window == nil ? nil : sequence(first: self as UIResponder, next: \.next).lazy.compactMap { $0 as? UIViewController }.first
        if window == nil { tickets.allObjects.forEach { $0.end() } } else { observeTransition() }
    }

    /// Registers once per transition; its end is the only thing that lowers the count.
    private func observeTransition() {
        // A stuck transaction never drains the outer pool.
        autoreleasepool {
            guard let watch = LayoutWatch.shared, let coordinator = viewController?.transitionCoordinator, coordinator !== observedCoordinator else { return }
            observedCoordinator = coordinator
            track(watch) { done in coordinator.animate(alongsideTransition: nil) { _ in done() } }
        }
    }

    /// `register` answers false when the transition takes no more callbacks; such a one is not counted.
    func track(_ watch: LayoutWatch, register: (@escaping () -> Void) -> Bool) {
        var ticket: LayoutWatch.TransitionTicket?
        var ended = false
        guard register({ ended = true; ticket?.end() }), !ended else { return }
        ticket = LayoutWatch.TransitionTicket(watch)
        tickets.add(ticket)
    }

    private func noteSurroundings() {
        LayoutWatch.shared?.surroundings(safeTop: safeAreaInsets.top, safeBottom: safeAreaInsets.bottom, window: window?.bounds.size ?? .zero)
    }
}

/// The flipped list itself: derives the position facts, and tells when to reveal.
final class ConversationCollectionView: UICollectionView {
    /// 最初の配置を終えて見せた後か。
    private(set) var revealed = false
    private var revealScheduled = false
    private var lastTopInset: CGFloat = 0
    var onLayout: (() -> Void)?
    override var contentOffset: CGPoint {
        didSet { LayoutWatch.shared?.offset(contentOffset.y) }
    }
    var onReveal: (() -> Void)?
    /// A finger, coasting, the wheel or a jump is moving the list.
    var isMoving: () -> Bool = { false }

    /// The newest edge. Flipped, so `adjustedContentInset.top` is the visual bottom.
    var minOffset: CGFloat { -adjustedContentInset.top }
    var maxOffset: CGFloat { clamped(.greatestFiniteMagnitude) }
    var distanceFromNewest: CGFloat { contentOffset.y - minOffset }
    var isFollowing: Bool { !isMoving() && distanceFromNewest <= 1 }
    /// Layout y of the visible area's newest edge.
    var newestVisibleY: CGFloat { contentOffset.y + adjustedContentInset.top }

    func clamped(_ y: CGFloat) -> CGFloat {
        NewestFirstGeometry.clamp(y, contentHeight: collectionViewLayout.collectionViewContentSize.height,
                                  viewHeight: bounds.height, inset: adjustedContentInset)
    }

    func showNewest() {
        if contentOffset.y != minOffset { contentOffset.y = minOffset }
    }

    override func adjustedContentInsetDidChange() {
        super.adjustedContentInsetDidChange()
        // The visual top inset (navigation bar and header) is the flipped view's bottom one.
        LayoutWatch.shared?.topInset(LayoutWatch.cpt(adjustedContentInset.bottom))
        LayoutWatch.shared?.adjustedTop(LayoutWatch.cpt(adjustedContentInset.top))
        // Following means resting on the previous newest edge; it moves to the new one.
        let wasFollowing = !isMoving() && contentOffset.y <= -lastTopInset + 1
        lastTopInset = adjustedContentInset.top
        collectionViewLayout.invalidateLayout()
        if wasFollowing { showNewest() }
    }

    /// LayoutWatch は番号だけを共有メモリへ書く（OSが前面で終了を求めて待つ間に止まっても、次の起動で読める）。
    override func layoutSubviews() {
        let watch = LayoutWatch.shared
        watch?.enter(rows: numberOfSections > 0 ? numberOfItems(inSection: 0) : 0, contentHeight: contentSize.height,
                     offsetY: contentOffset.y, width: bounds.width, height: bounds.height, bottomInset: contentInset.top)
        defer { watch?.exit() }
        #if DEBUG
        // 試験用の合成入力：表示から3秒後の最初の配置が、400個のセルへ属性を当てたまま戻らない。
        if Self.hangs, revealed, CACurrentMediaTime() - Self.revealedAt > 3 {
            for _ in 0..<400 { watch?.applied() }
            while true { Thread.sleep(forTimeInterval: 1) }
        }
        #endif
        super.layoutSubviews()
        if !revealed { scheduleReveal() }
        onLayout?()
    }

    #if DEBUG
    private static let hangs = ProcessInfo.processInfo.arguments.contains("-bellbot-preview-layout-hang")
    private static var revealedAt = CACurrentMediaTime()
    #endif

    /// 大きさが付いて行が見えた最初の配置の直後に、1回だけ見せる。
    private func scheduleReveal() {
        guard !revealScheduled, bounds.height > 0, !indexPathsForVisibleItems.isEmpty else { return }
        revealScheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self, !revealed else { return }
            revealed = true
            #if DEBUG
            Self.revealedAt = CACurrentMediaTime()
            if Self.hangs { DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) { [weak self] in self?.setNeedsLayout(); self?.layoutIfNeeded() } }
            #endif
            onReveal?()
        }
    }
}

/// ホイールマウスの1ノッチごとの移動を、トラックパッドと同じ減速する動きへ変える。
/// トラックパッドとMagic Mouseは表の標準の処理へそのまま渡す。
final class WheelScrollSmoother: NSObject {
    private weak var scrollView: UIScrollView?
    private let onStart: () -> Void
    private let onStop: () -> Void
    private var velocity: CGFloat = 0
    private var link: CADisplayLink?
    private(set) var isActive = false
    // 1ノッチの移動量の3倍を、毎フレーム0.9倍に減速しながら進む（ブラウザの平滑スクロールと同じ程度）。
    static let decayPerFrame: CGFloat = 0.9
    static let travelPerNotch: CGFloat = 3

    init(scrollView: UIScrollView, onStart: @escaping () -> Void, onStop: @escaping () -> Void) {
        self.scrollView = scrollView
        self.onStart = onStart
        self.onStop = onStop
        super.init()
        scrollView.panGestureRecognizer.allowedScrollTypesMask = .continuous
        let pan = UIPanGestureRecognizer(target: self, action: #selector(wheel(_:)))
        pan.allowedScrollTypesMask = .discrete
        pan.allowedTouchTypes = []
        scrollView.addGestureRecognizer(pan)
    }

    /// ノッチの移動量から、停止までの残り距離を速度に換算して足す。
    static func velocity(adding delta: CGFloat, to velocity: CGFloat) -> CGFloat {
        let base = delta.sign == velocity.sign ? velocity : 0
        return base + delta * travelPerNotch * 60 * (1 - decayPerFrame)
    }

    @objc private func wheel(_ pan: UIPanGestureRecognizer) {
        guard pan.state == .changed, let scrollView else { return }
        let delta = -pan.translation(in: scrollView).y
        pan.setTranslation(.zero, in: scrollView)
        guard delta != 0 else { return }
        velocity = Self.velocity(adding: delta, to: velocity)
        if link == nil {
            isActive = true
            onStart()
            let link = CADisplayLink(target: self, selector: #selector(tick(_:)))
            link.add(to: .main, forMode: .common)
            self.link = link
        }
    }

    @objc private func tick(_ link: CADisplayLink) {
        guard let scrollView else { stop(); return }
        let dt = CGFloat(link.targetTimestamp - link.timestamp)
        let inset = scrollView.adjustedContentInset
        // The layout's height is current even before the scroll view's content size catches up.
        let height = (scrollView as? UICollectionView)?.collectionViewLayout.collectionViewContentSize.height ?? scrollView.contentSize.height
        let lower = -inset.top
        let upper = NewestFirstGeometry.clamp(.greatestFiniteMagnitude, contentHeight: height, viewHeight: scrollView.bounds.height, inset: inset)
        let y = NewestFirstGeometry.clamp(scrollView.contentOffset.y + velocity * dt, contentHeight: height,
                                          viewHeight: scrollView.bounds.height, inset: inset)
        scrollView.contentOffset.y = y
        velocity *= pow(Self.decayPerFrame, dt * 60)
        if abs(velocity) < 20 || y == lower || y == upper { stop() }
    }

    func stop() {
        guard link != nil else { return }
        link?.invalidate()
        link = nil
        velocity = 0
        isActive = false
        onStop()
    }
}
