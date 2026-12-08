import XCTest

/// L4 evidence (contract 1.73, Cecil F6): the cold start of an unregistered, unsubscribed device, walked on a real simulator. PNGs go to /tmp/bellteam-248-evidence.
final class FirstScreenEvidenceUITests: XCTestCase {
    private let dir = "/tmp/bellteam-248-evidence"

    private func shot(_ app: XCUIApplication, _ name: String) {
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    }

    func testColdStartLayerOneOneTapAndLayerTwo() throws {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["first-screen-title"].waitForExistence(timeout: 30))
        shot(app, "1-layer1-cold-start")
        XCTAssertTrue(app.staticTexts["first-screen-footnote"].exists || app.otherElements["first-screen-footnote"].exists)
        // 1.74: no intermediate sheet; the one tap goes to the store's own purchase sheet (the Simulator has no Apple ID, so the store asks to sign in or refuses).
        app.buttons["first-screen-start"].tap()
        XCTAssertFalse(app.buttons["first-screen-purchase"].waitForExistence(timeout: 3))
        shot(app, "2-one-tap-store-sheet")
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for label in ["Cancel", "キャンセル", "Not Now", "今はしない"] where springboard.buttons[label].exists { springboard.buttons[label].tap(); break }
        _ = app.staticTexts["first-screen-error"].waitForExistence(timeout: 20)
        shot(app, "3-after-store-sheet")
        XCTAssertTrue(app.buttons["first-screen-join"].waitForExistence(timeout: 10))
        app.buttons["first-screen-join"].tap()
        XCTAssertTrue(app.buttons["first-screen-join-apple"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.switches["first-screen-handover"].exists)
        XCTAssertTrue(app.buttons["first-screen-handover"].exists)
        shot(app, "4-layer2-join")
    }

    func testWaitingQrPasteErrorKeepsTheText() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview-first-screen-qr"]
        app.launch()
        let field = app.textFields["return-link-field"]
        XCTAssertTrue(field.waitForExistence(timeout: 30))
        shot(app, "5a-waiting-qr")
        field.tap()
        field.typeText("not-a-code")
        app.buttons["return-link-use"].tap()
        _ = app.staticTexts["first-screen-error"].waitForExistence(timeout: 10)
        shot(app, "5b-waiting-qr-paste-error")
        XCTAssertEqual(field.value as? String, "not-a-code")
    }
}
