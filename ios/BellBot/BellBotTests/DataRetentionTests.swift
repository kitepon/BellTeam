import XCTest
@testable import BellBot

/// 古いデータ (data-retention.md "Settings screen and HTTP"): the wire formats that must survive a save.
final class DataRetentionTests: XCTestCase {
    func testStatusReadsNeverAndAnUnreadablePolicy() throws {
        let json = #"{"policy":{"version":1,"mode":"move","destination":"nas","days":{"chat":90,"workdirs":"never"}},"destinations":{"nas":{"ready":false,"reason":"auth_failed","server":"s"}},"lastRun":null,"waiting":null}"#
        let status = try JSONDecoder().decode(RetentionStatus.self, from: Data(json.utf8))
        XCTAssertEqual(status.policy?.days["workdirs"], RetentionPeriod(days: nil))
        XCTAssertNil(status.destinations["drive"])
        let unreadable = try JSONDecoder().decode(RetentionStatus.self, from: Data(#"{"policy":null,"destinations":{},"lastRun":null,"waiting":"no_choice"}"#.utf8))
        XCTAssertNil(unreadable.policy)
    }

    func testSaveSendsOnlyShownKindsAndANullDestination() throws {
        let policy = RetentionPolicy(mode: "delete", days: ["chat": RetentionPeriod(days: nil), "lattice": RetentionPeriod(days: 7)])
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(policy)) as? [String: Any])
        XCTAssertTrue(sent["destination"] is NSNull)
        let days = try XCTUnwrap(sent["days"] as? [String: Any])
        XCTAssertEqual(Set(days.keys), ["chat", "lattice"])
        XCTAssertEqual(days["chat"] as? String, "never")
        XCTAssertEqual(days["lattice"] as? Int, 7)
    }
}
