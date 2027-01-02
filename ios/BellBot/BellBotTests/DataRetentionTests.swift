import XCTest
@testable import BellBot

/// 古いデータ (data-retention.md "Settings screen and HTTP"): the wire formats that must survive a save.
final class DataRetentionTests: XCTestCase {
    @MainActor
    func testThePageFailsOnlyAfterAReadFails() async {
        let store = AppStore()
        store.api.baseURL = URL(string: "http://127.0.0.1:9")
        let home = SettingsHomeState()
        await home.loadRetention()
        XCTAssertFalse(home.retentionFailed)
        home.attach(store)
        await home.loadRetention()
        XCTAssertTrue(home.retentionFailed)
    }

    func testStatusReadsNeverAndAnUnreadablePolicy() throws {
        let json = #"{"policy":{"version":1,"mode":"move","destination":"nas","days":{"chat":90,"workdirs":"never"}},"destinations":{"nas":{"ready":false,"reason":"auth_failed","server":"s"}},"lastRun":null,"waiting":null}"#
        let status = try JSONDecoder().decode(RetentionStatus.self, from: Data(json.utf8))
        XCTAssertEqual(status.policy?.days["workdirs"], RetentionPeriod(days: nil))
        XCTAssertNil(status.destinations["drive"])
        let unreadable = try JSONDecoder().decode(RetentionStatus.self, from: Data(#"{"policy":null,"destinations":{},"lastRun":null,"waiting":"no_choice"}"#.utf8))
        XCTAssertNil(unreadable.policy)
    }

    func testGroupsFollowTheModeAndTheKindsTheServerSends() {
        let week = RetentionPeriod(days: 7)
        var days = Dictionary(uniqueKeysWithValues: ["chat", "workdirs", "transcripts", "projects", "lattice", "throughline"].map { ($0, week) })
        XCTAssertEqual(RetentionGroup.groups(deleting: false, days: days), [
            RetentionGroup(fate: .moved, kinds: ["chat", "workdirs", "transcripts", "lattice"]),
            RetentionGroup(fate: .deletedWithoutCopy, kinds: ["projects", "throughline"]),
        ])
        XCTAssertEqual(RetentionGroup.groups(deleting: true, days: days), [
            RetentionGroup(fate: .deleted, kinds: ["chat", "transcripts", "lattice", "projects", "throughline"]),
            RetentionGroup(fate: .untouched, kinds: ["workdirs"]),
        ])
        days["throughline"] = nil
        days["projects"] = nil
        XCTAssertEqual(RetentionGroup.groups(deleting: false, days: days).map(\.fate), [.moved])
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
