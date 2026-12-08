import XCTest

/// L4 evidence (contract 1.73, Cecil F6): the cold start of an unregistered, unsubscribed device, walked on a real simulator. PNGs go to /tmp/bellteam-248-evidence.
final class FirstScreenEvidenceUITests: XCTestCase {
    private let dir = "/tmp/bellteam-248-evidence"

    private func shot(_ app: XCUIApplication, _ name: String) {
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    }

    func testColdStartLayerOneConfirmationAndLayerTwo() throws {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["first-screen-title"].waitForExistence(timeout: 30))
        shot(app, "1-layer1-cold-start")
        app.buttons["first-screen-start"].tap()
        let purchase = app.buttons["first-screen-purchase"]
        XCTAssertTrue(purchase.waitForExistence(timeout: 20))
        shot(app, "2-confirmation-sheet")
        purchase.tap()
        shot(app, "3a-confirmation-spinner")
        _ = app.staticTexts["first-screen-error"].waitForExistence(timeout: 30)
        shot(app, "3b-confirmation-result")
        app.buttons["first-screen-purchase-cancel"].tap()
        XCTAssertTrue(app.buttons["first-screen-join"].waitForExistence(timeout: 10))
        app.buttons["first-screen-join"].tap()
        XCTAssertTrue(app.buttons["first-screen-join-apple"].waitForExistence(timeout: 10))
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
