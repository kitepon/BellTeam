import Foundation
import XCTest
@testable import BellBot

final class ConversationTimelineStateTests: XCTestCase {
    /// Events during a read must leave nothing behind (the app held 4.3 GB of message lists) and still get one more pass.
    @MainActor
    func testRequestsDuringAReadKeepNothingAndGetOneMorePass() async {
        let reader = ReadCoordinator()
        let (gate, open) = AsyncStream.makeStream(of: Void.self)
        var passes = 0
        let first = reader.request(repeatInterval: .zero, active: { true }) {
            passes += 1
            if passes == 1 { for await _ in gate { break } }
        }
        while passes == 0 { await Task.yield() }
        weak var held: NSObject?
        for _ in 0..<100 {
            let screenCopy = NSObject()
            held = screenCopy
            XCTAssertFalse(reader.request(repeatInterval: .zero, active: { true }) { _ = screenCopy }.started)
        }
        XCTAssertNil(held)
        open.yield()
        await first.task.value
        XCTAssertEqual(passes, 2)
        XCTAssertNil(reader.task)
    }

    func testIdenticalPendingTextsReconcileOnlyTheirAcceptedIDs() throws {
        let old = try message("old", text: "前の発言")
        let first = try message("server-first", text: "同じ本文")
        let second = try message("server-second", text: "同じ本文")
        var state = ConversationTimelineState()
        state.replaceReceived([old])
        state.beginSend(id: "local-first", body: "同じ本文", imageCount: 2, at: "2026-10-23T00:00:00Z")
        state.beginSend(id: "local-second", body: "同じ本文", imageCount: 0, at: "2026-10-23T00:00:01Z")
        XCTAssertEqual(state.visibleMessages.map(\.id), ["old", "local-first", "local-second"])
        XCTAssertEqual(state.visibleMessages[1].imageCount, 2)

        state.acceptSend(id: "local-second", serverID: "server-second")
        state.replaceReceived([old, second])
        XCTAssertEqual(state.visibleMessages.map(\.id), ["old", "server-second", "local-first"])
        XCTAssertEqual(state.visibleMessages.last?.status, "submitting")

        state.acceptSend(id: "local-first", serverID: "server-first")
        state.replaceReceived([old, first, second])
        XCTAssertEqual(state.visibleMessages.map(\.id), ["old", "server-first", "server-second"])
    }

    func testRefreshUpdatesKnownStatusAndAppendsOnlyCursorAdditions() throws {
        let running = try message("first", text: "依頼", delivery: "running")
        let delivered = try message("first", text: "依頼", delivery: "delivered")
        let next = try message("next", text: "回答")
        let older = try message("older", text: "過去")
        var state = ConversationTimelineState()
        state.replaceReceived([running])
        XCTAssertEqual(state.mergeRefresh(latest: [delivered], after: [next]), 1)
        XCTAssertEqual(state.visibleMessages.map(\.id), ["first", "next"])
        XCTAssertEqual(state.visibleMessages.first?.status, "delivered")
        XCTAssertEqual(state.mergeRefresh(latest: [delivered, next], after: [next]), 0)
        XCTAssertEqual(state.prependReceived([older, running]).map(\.id), ["older"])
        XCTAssertEqual(state.visibleMessages.map(\.id), ["older", "first", "next"])
    }

    /// a471-refresh-jump：最新の頁の読み直しが短い・空でも、持っている行は一つも消えず、並びも変わらない。新着は末尾へ足すだけ。
    func testRefreshWithAShortOrEmptyLatestPageRemovesNoHeldRow() throws {
        var state = ConversationTimelineState()
        let held = try (1...40).map { try message("m\($0)", text: "行\($0)", delivery: "delivered") }
        state.replaceReceived(held)
        XCTAssertEqual(state.mergeRefresh(latest: [], after: []), 0)
        XCTAssertEqual(state.receivedMessages.map(\.id), held.map(\.id), "空の頁で何も消えない")
        XCTAssertEqual(state.mergeRefresh(latest: Array(held.suffix(3)), after: []), 0)
        XCTAssertEqual(state.receivedMessages.map(\.id), held.map(\.id), "短い頁で何も消えない")
        let fresh = try message("m41", text: "新着", delivery: "delivered")
        XCTAssertEqual(state.mergeRefresh(latest: [fresh], after: [fresh]), 1)
        XCTAssertEqual(state.receivedMessages.map(\.id), held.map(\.id) + ["m41"], "新着は末尾へ足すだけ")
        _ = state.prependReceived(try (1...3).map { try message("o\($0)", text: "過去\($0)", delivery: "delivered") })
        XCTAssertEqual(state.receivedMessages.suffix(41).map(\.id), held.map(\.id) + ["m41"], "過去を足しても最新の部分は残る")
    }

    /// a471-iphone-flash-jump-177：開き直した時の最初の頁は、重なる所から後ろだけを足す。持っている行は消えない。重ならなければ何もしない。
    func testReopenMergesTheLatestPageFromTheOverlapAndDropsNothing() throws {
        var state = ConversationTimelineState()
        let held = try (1...40).map { try message("m\($0)", text: "行\($0)", delivery: "delivered") }
        state.replaceReceived(held)
        let page = try (31...50).map { try message("m\($0)", text: "行\($0)", delivery: "delivered") }
        XCTAssertTrue(state.mergeLatestPage(page))
        XCTAssertEqual(state.receivedMessages.map(\.id), (1...50).map { "m\($0)" }, "古い側の m1〜m30 は残り、m41〜m50 だけが足される")
        let far = try (100...110).map { try message("m\($0)", text: "行\($0)", delivery: "delivered") }
        XCTAssertFalse(state.mergeLatestPage(far), "一つも重ならない頁は足さない（呼び手が入れ替える）")
        XCTAssertEqual(state.receivedMessages.count, 50)
    }

    func testPrefetchKeepsOneScreenOrTwoSecondsOfUpwardSpeedAbove() {
        let page = ConversationHistoryPage.self
        XCTAssertEqual([page.firstPage, page.refreshPage, page.pageSize], [1000, 10, 1000])
        // 画面800pt: 上に1画面分の描いた高さがあれば頼まない。
        XCTAssertFalse(page.needsOlder(pointsAbove: 800, viewHeight: 800, upwardSpeed: 0))
        XCTAssertTrue(page.needsOlder(pointsAbove: 799, viewHeight: 800, upwardSpeed: 0), "1画面に満たない")
        XCTAssertFalse(page.needsOlder(pointsAbove: 5000, viewHeight: 800, upwardSpeed: 2400), "2秒分4800ptを超えて残っている")
        XCTAssertTrue(page.needsOlder(pointsAbove: 4799, viewHeight: 800, upwardSpeed: 2400), "速く上へ読む時は2秒分を残す")
        XCTAssertEqual(page.query("2026-11-20T11:00:00.123+09:00"), "2026-11-20T11%3A00%3A00.123%2B09%3A00")
    }

    /// machine-stream.md "Held unfinished rows are re-read".
    @MainActor
    func testHeldUnfinishedRowIsReadAgainHoweverManyRowsFollow() async throws {
        for count in [9, 10, 12, 25] {
            let sent = try message("u", text: "依頼")
            let done = try message("u", text: "依頼", delivery: "delivered")
            let rows = try (1...count).map { try message("r\($0)", text: "行", delivery: "delivered") }
            let server = [done] + rows
            var state = ConversationTimelineState()
            // U is the last held row and every following row arrives in one refresh.
            state.replaceReceived([sent])
            let latest = Array(server.suffix(10))
            _ = state.mergeRefresh(latest: latest, after: rows)
            var reads = 0
            let walk = await rereadUnfinishedRows(base: Set((latest + rows).map(\.id)), timeline: state) { successor in
                reads += 1
                let end = server.firstIndex { $0.id == successor.id }!
                return Array(server[..<end].suffix(10))
            }
            state.apply(walk)
            XCTAssertEqual(state.receivedMessages.first?.status, "delivered", "\(count)")
            XCTAssertEqual(state.receivedMessages.map(\.id), server.map(\.id))
            XCTAssertEqual(reads > 0, count >= 10, "\(count)")
        }
    }

    @MainActor
    func testExtraPageWithoutTheRowContinuesAndAFailedOneKeepsTheRows() async throws {
        let sent = try message("u", text: "依頼")
        let done = try message("u", text: "依頼", delivery: "delivered")
        let gap = try (1...10).map { try message("g\($0)", text: "行", delivery: "delivered") }
        let tail = try message("t", text: "行", delivery: "delivered")
        let server = [done] + gap + [tail]
        var state = ConversationTimelineState()
        state.replaceReceived([sent, tail])
        var reads = 0
        let walk = await rereadUnfinishedRows(base: ["t"], timeline: state) { successor in
            reads += 1
            let end = server.firstIndex { $0.id == successor.id }!
            return Array(server[..<end].suffix(10))
        }
        state.apply(walk)
        XCTAssertEqual(reads, 2)
        XCTAssertEqual(state.receivedMessages.map(\.id), server.map(\.id))
        XCTAssertEqual(state.receivedMessages.first?.status, "delivered")

        state.replaceReceived([sent, tail])
        state.apply(await rereadUnfinishedRows(base: ["t"], timeline: state) { _ in throw URLError(.timedOut) })
        XCTAssertEqual(state.receivedMessages.map(\.id), ["u", "t"])
        XCTAssertTrue(state.goneRows.isEmpty, "a failed read proves nothing about the row")
    }

    /// A server without the read by id: a row it no longer has is walked for once, not on every refresh.
    @MainActor
    func testARowTheServerNoLongerHasIsWalkedOnce() async throws {
        let gone = try message("gone", text: "依頼")
        let server = try (1...200).map { try message("r\($0)", text: "行", delivery: "delivered") }
        var state = ConversationTimelineState()
        state.replaceReceived([gone] + server)
        var reads = 0
        var perRefresh: [Int] = []
        for _ in 1...2 {
            reads = 0
            let walk = await rereadUnfinishedRows(base: Set(server.suffix(10).map(\.id)), timeline: state) { successor in
                reads += 1
                let end = server.firstIndex { $0.id == successor.id }!
                return Array(server[..<end].suffix(10))
            }
            state.apply(walk)
            perRefresh.append(reads)
        }
        XCTAssertEqual(perRefresh, [191, 0], "the first refresh walks to the base rows, the next one does not")
        XCTAssertEqual(state.receivedMessages.count, 201, "the held row stays")
    }

    func testRevisionMovesOnlyWhenARowChangesAndTheFoldIsKeptUntilThen() throws {
        let first = try message("first", text: "依頼")
        let second = try message("second", text: "回答", delivery: "delivered")
        var state = ConversationTimelineState()
        state.replaceReceived([first, second])
        let revision = state.revision
        let folded = FoldedRows()
        let rows = folded(state, inRoom: false)

        XCTAssertEqual(state.mergeRefresh(latest: [first, second], after: []), 0)
        state.apply(RereadRows(pages: [([first], "second")]))
        state.replaceReceived([first, second])
        state.rejectSend(id: "absent")
        XCTAssertEqual(state.revision, revision)
        let again = folded(state, inRoom: false)
        XCTAssertTrue(rows.withUnsafeBufferPointer { held in again.withUnsafeBufferPointer { held.baseAddress == $0.baseAddress } })

        state.apply(RereadRows(pages: [([try message("first", text: "依頼", delivery: "delivered")], "second")]))
        XCTAssertNotEqual(state.revision, revision)
        XCTAssertEqual(folded(state, inRoom: false).first?.delivery, "delivered")
        let sent = state.revision
        state.beginSend(id: "local", body: "次", imageCount: 0, at: "2026-10-23T00:00:02Z")
        XCTAssertNotEqual(state.revision, sent)
        XCTAssertEqual(folded(state, inRoom: false).map(\.id), ["first", "second", "local"])

        // A seat tab starts a new state: written as often as the one it replaces, it still draws its own rows.
        var other = ConversationTimelineState()
        other.replaceReceived([second])
        XCTAssertEqual(folded(other, inRoom: false).map(\.id), ["second"])
        var third = ConversationTimelineState()
        third.replaceReceived([first])
        XCTAssertEqual(folded(third, inRoom: false).map(\.id), ["first"])
    }

    /// machine-stream.md "One read by id": however many held rows are unfinished, they come in one read of at most 50 ids.
    @MainActor
    func testUnfinishedRowsComeInOneReadByIDAndOnlyHeldRowsAreReplaced() async throws {
        let held = try (1...120).map { try message("u\($0)", text: "依頼") }
        let tail = try (1...10).map { try message("t\($0)", text: "行", delivery: "delivered") }
        var state = ConversationTimelineState()
        state.replaceReceived(held + tail)
        let ids = state.unfinishedIDs(excluding: Set(tail.map(\.id)))
        XCTAssertEqual(ids, held.map(\.id))

        var asked: [[String]] = []
        let rows = await readUnfinishedRows(ids: ids + ["u120"]) { chunk in
            asked.append(chunk)
            // u7 is gone on the server, and the server adds a row the app does not hold.
            let found = try chunk.filter { $0 != "u7" }.map { try self.message($0, text: "依頼", delivery: "delivered") }
            return RowsByIDResponse(items: found + [try self.message("unheld-\(asked.count)", text: "他", delivery: "delivered")], byIds: true)
        }
        XCTAssertEqual(asked.map(\.count), [50, 50, 20])
        XCTAssertEqual(asked.flatMap { $0 }, held.map(\.id).reversed())

        let before = state.receivedMessages.map(\.id)
        XCTAssertEqual(state.mergeRefresh(latest: try XCTUnwrap(rows), after: []), 0)
        XCTAssertEqual(state.receivedMessages.map(\.id), before)
        XCTAssertEqual(state.unfinishedIDs(excluding: []), ["u7"])
    }

    @MainActor
    func testAnAnswerWithoutByIDsMeansAnOlderServerAndAFailedReadChangesNothing() async throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let newestPage = try decoder.decode(RowsByIDResponse.self, from: Data(#"{"items":[],"has_more":false,"remaining_before":0}"#.utf8))
        XCTAssertNil(newestPage.byIds)
        XCTAssertEqual(try decoder.decode(RowsByIDResponse.self, from: Data(#"{"items":[],"by_ids":true}"#.utf8)).byIds, true)

        var reads = 0
        let older = await readUnfinishedRows(ids: (1...60).map { "u\($0)" }) { _ in reads += 1; return newestPage }
        XCTAssertNil(older)
        XCTAssertEqual(reads, 1)

        let done = try message("u60", text: "依頼", delivery: "delivered")
        reads = 0
        let partial = await readUnfinishedRows(ids: (1...60).map { "u\($0)" }) { _ in
            reads += 1
            if reads == 2 { throw URLError(.timedOut) }
            return RowsByIDResponse(items: [done], byIds: true)
        }
        XCTAssertEqual(partial?.map(\.id), ["u60"])
        let none = await readUnfinishedRows(ids: ["u1"]) { _ in throw URLError(.timedOut) }
        XCTAssertEqual(none?.count, 0)
    }

    private func message(_ id: String, text: String, delivery: String = "running") throws -> TimelineMessage {
        let data = try JSONSerialization.data(withJSONObject: [
            "id": id, "kind": "message", "direction": "outgoing", "at": "2026-10-23T00:00:00Z",
            "message": text, "delivery": delivery,
        ])
        return try JSONDecoder().decode(TimelineMessage.self, from: data)
    }
}
