import XCTest

final class RoomRecipientUITests: XCTestCase {
    func testTickingMembersKeepsThePickerOpen() {
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview"]
        app.launch()
        let room = app.staticTexts["計画室"]
        XCTAssertTrue(room.waitForExistence(timeout: 10))
        room.tap()
        let picker = app.buttons["room-recipient"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5))
        picker.tap()
        let first = app.buttons["ユキ"], second = app.buttons["ナギ"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        first.tap()
        XCTAssertTrue(second.waitForExistence(timeout: 3), "the picker stays open after one member")
        second.tap()
        sleep(1)
        XCTAssertTrue(first.exists && second.exists, "the picker stays open after two members")
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        shot.lifetime = .keepAlways
        add(shot)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.15)).tap()
        XCTAssertTrue(second.waitForNonExistence(timeout: 3), "a tap outside closes it")
        XCTAssertTrue(picker.label.contains("2人"), picker.label)
        app.terminate()
    }
}
