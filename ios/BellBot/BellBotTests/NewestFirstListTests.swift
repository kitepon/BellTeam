import SwiftUI
import UIKit
import XCTest
@testable import BellBot

/// Arithmetic of the flipped, newest-first list (conversation.md "Log layout and reading position").
final class NewestFirstListTests: XCTestCase {
    func testRowsStackFromTheNewestEdge() {
        let list = NewestFirstGeometry(heights: [100, 50, 30], available: 100)
        XCTAssertEqual(list.origins, [0, 117, 184])
        XCTAssertEqual(list.rawHeight, 234)
        XCTAssertEqual(list.contentHeight, 234)
        XCTAssertEqual(list.firstIndex(endingAfter: 0), 0)
        XCTAssertEqual(list.firstIndex(endingAfter: 100), 1)
        XCTAssertEqual(list.firstIndex(endingAfter: 500), 3)
    }

    func testShortListIsPushedToTheTop() {
        let list = NewestFirstGeometry(heights: [100], available: 500)
        XCTAssertEqual(list.rawHeight, 120)
        XCTAssertEqual(list.contentHeight, 500)
        XCTAssertEqual(list.origins, [380])
    }

    func testOlderPageLeavesTheAnchorAndNewRowsMoveIt() {
        let before = NewestFirstGeometry(heights: [100, 50], available: 100)
        let older = NewestFirstGeometry(heights: [100, 50, 400, 400], available: 100)
        XCTAssertEqual(older.maxY(1) - before.maxY(1), 0)
        let newer = NewestFirstGeometry(heights: [80, 100, 50], available: 100)
        XCTAssertEqual(newer.maxY(2) - before.maxY(1), 97, "the new row and its spacing")
    }

    func testOffsetStaysBetweenTheNewestAndTheFarEdge() {
        let inset = UIEdgeInsets(top: 18, left: 0, bottom: 50, right: 0)
        func clamp(_ y: CGFloat, content: CGFloat = 1000) -> CGFloat {
            NewestFirstGeometry.clamp(y, contentHeight: content, viewHeight: 600, inset: inset)
        }
        XCTAssertEqual(clamp(-100), -18)
        XCTAssertEqual(clamp(200), 200)
        XCTAssertEqual(clamp(900), 450)
        XCTAssertEqual(clamp(900, content: 100), -18)
    }

    @MainActor
    func testEntranceEffectOnlyForRowsAheadOfEveryShownRow() throws {
        func message(_ id: String, outgoing: Bool = false) throws -> TimelineMessage {
            try JSONDecoder().decode(TimelineMessage.self, from: Data(
                #"{"id":"\#(id)","at":"2026-01-01T00:00:00Z","direction":"\#(outgoing ? "outgoing" : "incoming")"}"#.utf8))
        }
        typealias Coordinator = ConversationList<EmptyView>.Coordinator
        let messages = ["new": try message("new"), "sent": try message("sent", outgoing: true)]
        XCTAssertEqual(Coordinator.entering(rows: [.message("new"), .message("b"), .message("a"), .message("older")],
                                            previous: [.message("b"), .message("a")], messages: messages), [.message("new")])
        XCTAssertEqual(Coordinator.entering(rows: [.message("new"), .message("sent"), .message("a")],
                                            previous: [.message("local-pending-1"), .message("a")], messages: messages), [.message("new")])
    }
}
