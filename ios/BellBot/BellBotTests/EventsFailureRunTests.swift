import XCTest
@testable import BellBot

/// SSEの切断が属する「失敗の連続」。30秒を超えた接続の終わりは新しい連続の1回目で、診断（5回目）に届かない。
@MainActor
final class EventsFailureRunTests: XCTestCase {
    func testDisconnectAfterLongConnectionStartsNewRun() {
        // 4回失敗が続いたあとに68秒つながり、計画された入れ替えで切れた（BugHub 4d34d16d）。
        XCTAssertEqual(AppStore.eventsFailures(afterDisconnectWith: 4, connectedFor: 68), 1)
    }

    func testQuickFailuresKeepCounting() {
        XCTAssertEqual(AppStore.eventsFailures(afterDisconnectWith: 4, connectedFor: 0.4), 5)
        XCTAssertEqual(AppStore.eventsFailures(afterDisconnectWith: 0, connectedFor: 30), 1)
    }
}
