import XCTest
@testable import BellBot

final class HomeSectionTests: XCTestCase {
    func testEachListHasItsOwnStorageKeyAndStartsOpen() {
        XCTAssertEqual(HomeSection.rooms.storageKey, "bellteam.home.rooms.expanded")
        XCTAssertEqual(HomeSection.members.storageKey, "bellteam.home.members.expanded")
        let suite = "HomeSectionTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        XCTAssertTrue(defaults.object(forKey: HomeSection.rooms.storageKey) == nil)
        defaults.set(false, forKey: HomeSection.rooms.storageKey)
        XCTAssertFalse(defaults.bool(forKey: HomeSection.rooms.storageKey))
        XCTAssertNil(defaults.object(forKey: HomeSection.members.storageKey))
    }
}
