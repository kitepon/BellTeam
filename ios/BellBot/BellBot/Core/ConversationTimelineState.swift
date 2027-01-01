import Foundation

// サーバーの履歴を正本とし、受付前の本人発言だけを画面内で重ねる。
struct ConversationTimelineState {
    private(set) var receivedMessages: [TimelineMessage] = [] { didSet { revision = UUID() } }
    private var pendingSends: [PendingSend] = [] { didSet { if pendingSends != oldValue { revision = UUID() } } }
    /// Names the content of `visibleMessages`: every mutator writes only on a change, so an equal value means equal rows.
    /// Unique across states too: a seat tab starts a new state, and its rows must not pass for the ones of the state it replaced.
    private(set) var revision = UUID()

    var visibleMessages: [TimelineMessage] {
        guard !pendingSends.isEmpty else { return receivedMessages }
        let receivedIDs = Set(receivedMessages.map(\.id))
        return receivedMessages + pendingSends.filter { pending in
            guard let acceptedID = pending.acceptedID else { return true }
            return !receivedIDs.contains(acceptedID)
        }.map(\.message)
    }

    mutating func replaceReceived(_ items: [TimelineMessage]) {
        if receivedMessages != items { receivedMessages = items }
        goneRows = []
        reconcileAcceptedSends()
    }

    mutating func appendReceived(_ item: TimelineMessage) {
        receivedMessages.append(item)
        reconcileAcceptedSends()
    }

    mutating func prependReceived(_ items: [TimelineMessage]) -> [TimelineMessage] {
        let known = Set(receivedMessages.map(\.id))
        let older = items.filter { !known.contains($0.id) }
        if !older.isEmpty { receivedMessages = older + receivedMessages }
        reconcileAcceptedSends()
        return older
    }

    // 既知行の配送状態を最新ページから更新し、cursor以降だけを末尾へ加える。
    mutating func mergeRefresh(latest: [TimelineMessage], after: [TimelineMessage]) -> Int {
        let known = Set(receivedMessages.map(\.id))
        let additions = after.filter { !known.contains($0.id) }
        let indices = Dictionary(uniqueKeysWithValues: receivedMessages.enumerated().map { ($0.element.id, $0.offset) })
        var updated = receivedMessages
        var changed = !additions.isEmpty
        for item in latest {
            if let index = indices[item.id], updated[index] != item {
                updated[index] = item
                changed = true
            }
        }
        if changed {
            updated.append(contentsOf: additions)
            receivedMessages = updated
        }
        reconcileAcceptedSends()
        return additions.count
    }

    /// machine-stream.md "Held unfinished rows are re-read".
    private static let unfinished: Set<String> = ["queued", "dispatching", "running", "steered", "unknown"]

    func unfinishedIDs(excluding returned: Set<String>) -> [String] {
        receivedMessages.filter { item in
            !returned.contains(item.id)
                && ([item.delivery].compactMap { $0 } + (item.deliveries ?? []).map(\.delivery)).contains(where: Self.unfinished.contains)
        }.map(\.id)
    }

    /// Unfinished rows a whole walk did not find: they are not in the server's history, so no later refresh walks for them again.
    private(set) var goneRows = Set<String>()

    /// Puts every page of one walk into the list at once: held rows are updated, unheld ones are inserted, in page order,
    /// right before the row their page was read before. One pass over the list however many pages there are.
    mutating func apply(_ walk: RereadRows) {
        goneRows.formUnion(walk.gone)
        var known = Set(receivedMessages.map(\.id))
        var updates: [String: TimelineMessage] = [:]
        var inserts: [String: [TimelineMessage]] = [:]
        for page in walk.pages {
            let anchored = known.contains(page.before)
            for item in page.rows {
                if known.contains(item.id) { updates[item.id] = item }
                else if anchored { known.insert(item.id); inserts[page.before, default: []].append(item) }
            }
        }
        var updated: [TimelineMessage] = []
        updated.reserveCapacity(known.count)
        var changed = !inserts.isEmpty
        func emit(_ row: TimelineMessage) {
            inserts[row.id]?.forEach(emit)
            let next = updates[row.id] ?? row
            if next != row { changed = true }
            updated.append(next)
        }
        receivedMessages.forEach(emit)
        if changed { receivedMessages = updated }
        reconcileAcceptedSends()
    }

    /// 開き直した時に届く最初の頁。持っている行と重なれば、頁の行で既知を直し、既知の最後より後の行だけ足して true を返す（持っている行は消さない）。
    /// 一つも重ならなければ（出ている間に頁の大きさより多く進んだ）何もせず false を返す。
    mutating func mergeLatestPage(_ items: [TimelineMessage]) -> Bool {
        let known = Set(receivedMessages.map(\.id))
        guard let lastKnown = items.lastIndex(where: { known.contains($0.id) }) else { return false }
        _ = mergeRefresh(latest: items, after: Array(items[(lastKnown + 1)...]))
        return true
    }

    mutating func beginSend(id: String, body: String, imageCount: Int, fileNames: [String] = [], at: String, replyTo: ReplyReference? = nil) {
        pendingSends.append(PendingSend(id: id, body: body, imageCount: imageCount, fileNames: fileNames, at: at, replyTo: replyTo, acceptedID: nil))
    }

    mutating func acceptSend(id: String, serverID: String) {
        if let index = pendingSends.firstIndex(where: { $0.id == id }) {
            pendingSends[index].acceptedID = serverID
        }
        reconcileAcceptedSends()
    }

    mutating func rejectSend(id: String) {
        pendingSends.removeAll { $0.id == id }
    }

    private mutating func reconcileAcceptedSends() {
        guard pendingSends.contains(where: { $0.acceptedID != nil }) else { return }
        let receivedIDs = Set(receivedMessages.map(\.id))
        pendingSends.removeAll { pending in
            pending.acceptedID.map(receivedIDs.contains) ?? false
        }
    }
}

/// The rows the log draws. Folds once per `revision`: each pass of the screen then reads the same array,
/// so comparing it with the last one is an identity check of its storage (conversation.md "Log layout and reading position").
final class FoldedRows {
    private var revision: UUID?
    private var rows: [TimelineMessage] = []

    func callAsFunction(_ timeline: ConversationTimelineState, inRoom: Bool) -> [TimelineMessage] {
        if revision != timeline.revision {
            rows = timeline.visibleMessages.machineFolded(inRoom: inRoom)
            revision = timeline.revision
        }
        return rows
    }
}

/// machine-stream.md "One read by id": asks for the held unfinished rows by id, at most `idsPerRead` a request, newest rows first.
/// nil: an answer came without `by_ids` (a server from before that read), so the caller reads them page by page as before.
/// A failed read ends it with the rows read so far; nothing is shown and the next refresh asks again.
@MainActor
func readUnfinishedRows(ids: [String], idsPerRead: Int = 50, read: ([String]) async throws -> RowsByIDResponse) async -> [TimelineMessage]? {
    var seen = Set<String>()
    let newestFirst = ids.reversed().filter { seen.insert($0).inserted }
    var rows: [TimelineMessage] = []
    for start in stride(from: 0, to: newestFirst.count, by: idsPerRead) {
        guard let answer = try? await read(Array(newestFirst[start..<min(start + idsPerRead, newestFirst.count)])) else { break }
        guard answer.byIds == true else { return nil }
        rows += answer.items
    }
    return rows
}

/// What one walk read: its pages, and the rows it looked for through the whole list without finding.
struct RereadRows {
    var pages: [(rows: [TimelineMessage], before: String)] = []
    var gone: [String] = []
}

/// Reads, just before its successor, each unfinished held row that the base reads (`base`) did not return.
/// A failed read ends it; what was read is still applied and the next refresh asks again.
/// The walk keeps its own order of the rows and never copies the list per page (a server without the read by id takes this path on every refresh).
@MainActor
func rereadUnfinishedRows(base: Set<String>, timeline: ConversationTimelineState,
                          read: (TimelineMessage) async throws -> [TimelineMessage]) async -> RereadRows {
    var result = RereadRows()
    let ids = timeline.unfinishedIDs(excluding: base).filter { !timeline.goneRows.contains($0) }
    guard !ids.isEmpty else { return result }
    var order = timeline.receivedMessages
    var position = Dictionary(uniqueKeysWithValues: order.enumerated().map { ($0.element.id, $0.offset) })
    func successor(of id: String) -> TimelineMessage? {
        guard let index = position[id], index + 1 < order.count else { return nil }
        return order[index + 1]
    }
    var returned = base
    for id in ids {
        var cursor = successor(of: id)
        var walked = false
        while !returned.contains(id), let next = cursor {
            guard let page = try? await read(next) else { return result }
            walked = true
            returned.formUnion(page.map(\.id))
            result.pages.append((page, next.id))
            let additions = page.filter { position[$0.id] == nil }
            if !additions.isEmpty, let index = position[next.id] {
                order.insert(contentsOf: additions, at: index)
                for moved in index..<order.count { position[order[moved].id] = moved }
                cursor = successor(of: id)
            } else {
                cursor = base.contains(next.id) ? nil : successor(of: next.id)
            }
        }
        if walked, !returned.contains(id) { result.gone.append(id) }
    }
    return result
}

private struct PendingSend: Equatable {
    let id: String
    let body: String
    let imageCount: Int
    let fileNames: [String]
    let at: String
    let replyTo: ReplyReference?
    var acceptedID: String?

    var message: TimelineMessage {
        TimelineMessage(id: id, kind: "message", direction: "outgoing", sender: nil, targets: nil,
                        at: at, message: body, image: imageCount > 0,
                        imageCount: imageCount > 0 ? imageCount : nil, imageUrl: nil, imageUrls: nil,
                        delivery: acceptedID == nil ? "submitting" : "accepted", deliveries: nil,
                        routing: nil, peerName: nil, peerPosition: nil, secretRequest: nil, ownerQuestion: nil,
                        replyTo: replyTo, files: fileNames.isEmpty ? nil : fileNames.map { MessageFile(name: $0, size: nil) })
    }
}

/// The one read of a conversation in flight. A request while it runs only asks it for one more pass. Events request and do
/// not wait: with events arriving steadily the read never ends, and each waiter would keep its own copy of the message list.
@MainActor
final class ReadCoordinator {
    private(set) var task: Task<Void, Never>?
    private var again = false
    private var generation = 0

    /// `started` is false when the request joined the read in flight; `read` and `active` are then dropped.
    @discardableResult
    func request(repeatInterval: Duration, active: @escaping () -> Bool,
                 read: @escaping @MainActor () async -> Void) -> (task: Task<Void, Never>, started: Bool) {
        if let task {
            again = true
            return (task, false)
        }
        generation += 1
        let current = generation
        let task = Task { @MainActor in
            repeat {
                again = false
                await read()
                if again { try? await Task.sleep(for: repeatInterval) }
            } while again && !Task.isCancelled && active()
            if generation == current { self.task = nil }
        }
        self.task = task
        return (task, true)
    }

    func cancel() {
        task?.cancel()
        task = nil
        again = false
        generation += 1
    }
}
