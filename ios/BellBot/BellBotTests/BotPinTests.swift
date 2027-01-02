import Foundation
import XCTest
@testable import BellBot

/// a480: pinned members first by pinnedAt (then id); the rest keep their order; a body without pins is all unpinned.
final class BotPinTests: XCTestCase {
    private func bots(_ rows: [(String, String?)]) throws -> [Bot] {
        let body = rows.map { id, pinnedAt in
            """
            {"id":"\(id)","name":"\(id)","displayName":"\(id)","harness":"codex","model":"","reasoningEffort":"","fastMode":false,
             "color":"indigo","profileText":"","personality":"","speechStyle":"","position":"","role":"","avatar":"","online":true,
             "recent":null\(pinnedAt.map { ",\"pinnedAt\":\"\($0)\"" } ?? "")}
            """
        }.joined(separator: ",")
        return try JSONDecoder().decode(BotsResponse.self, from: Data("{\"bots\":[\(body)]}".utf8)).bots
    }

    func testPinnedFirstOrdersByPinTimeThenIdAndKeepsTheRest() throws {
        let list = try bots([("d", nil), ("b", "2026-11-21T09:00:00Z"), ("c", nil), ("a", "2026-11-21T10:00:00Z"), ("e", "2026-11-21T09:00:00Z")])
        XCTAssertEqual(list.pinnedFirst().map(\.id), ["b", "e", "a", "d", "c"])
        XCTAssertEqual(list.map(\.isPinned), [false, true, false, true, true])
    }

    func testBodyWithoutPinsIsUnchanged() throws {
        let list = try bots([("x", nil), ("y", nil)])
        XCTAssertEqual(list.pinnedFirst().map(\.id), ["x", "y"])
    }
}

/// Room pins and the room row's lamp.
final class RoomPinTests: XCTestCase {
    private func rooms(_ extra: [(String, String)]) throws -> [Room] {
        let body = extra.map { id, fields in
            #"{"id":"\#(id)","name":"\#(id)","purpose":"","memberIds":["a","b"],"avatar":""\#(fields)}"#
        }.joined(separator: ",")
        return try JSONDecoder().decode(RoomsResponse.self, from: Data("{\"rooms\":[\(body)]}".utf8)).rooms
    }

    private func bot(_ id: String, online: Bool, working: Bool = false, deleting: Bool = false) throws -> Bot {
        try JSONDecoder().decode(Bot.self, from: Data("""
        {"id":"\(id)","name":"n","displayName":"\(id)","harness":"h","model":"m","reasoningEffort":"e","fastMode":false,
         "color":"c","position":"","avatar":"","online":\(online),"deleting":\(deleting)\(working ? ",\"currentWork\":{\"state\":\"working\"}" : "")}
        """.utf8))
    }

    func testPinnedRoomsComeFirstAndOldBodiesHaveNoPin() throws {
        let list = try rooms([("c", ""), ("b", #","pinned":true,"pinnedAt":"2027-01-02T10:00:00Z""#),
                              ("d", #","pinned":false,"pinnedAt":null"#), ("a", #","pinned":true,"pinnedAt":"2027-01-02T11:00:00Z""#)])
        XCTAssertEqual(list.pinnedFirst().map(\.id), ["b", "a", "c", "d"])
        XCTAssertNil(list[0].pinned)
        XCTAssertEqual(list[2].pinned, false)
    }

    func testLampFollowsMembersAndFallsBackUntilTheyAreRead() throws {
        let room = try rooms([("r", #","online":true,"working":true"#)])[0]
        XCTAssertTrue(room.presence(bots: []).working)
        let idle = room.presence(bots: [try bot("a", online: true), try bot("z", online: true, working: true)])
        XCTAssertEqual([idle.online, idle.working], [true, false])
        XCTAssertTrue(room.presence(bots: [try bot("b", online: true, working: true)]).working)
        let gone = room.presence(bots: [try bot("a", online: true, working: true, deleting: true)])
        XCTAssertEqual([gone.online, gone.working], [false, false])
    }
}
