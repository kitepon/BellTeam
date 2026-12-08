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
        // 1.75: Layer 2 is Apple / Google / Back only; the hand-over is in Settings.
        XCTAssertFalse(app.switches["first-screen-handover"].exists)
        XCTAssertFalse(app.buttons["first-screen-handover"].exists)
        shot(app, "4-layer2-join")
    }

    func testLayerOneStandsAsATwoChoicePairWithTheFootnoteBelow() throws {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["first-screen-join"].waitForExistence(timeout: 30))
        let join = app.buttons["first-screen-join"].frame
        XCTAssertGreaterThan(app.descendants(matching: .any)["first-screen-footnote"].firstMatch.frame.minY, join.maxY)
        XCTAssertLessThan(app.descendants(matching: .any)["first-screen-free-period"].firstMatch.frame.minY, join.minY)
    }

    private func openBilling(_ app: XCUIApplication) {
        let page = app.buttons["settings-row-billing"]
        for _ in 0..<6 where !page.exists || !page.isHittable { app.swipeUp() }
        XCTAssertTrue(page.waitForExistence(timeout: 30))
        page.tap()
    }

    private func settingsArguments(_ extra: [String] = []) -> [String] {
        ["-bellbot-preview-paid", "-bellbot-preview-settings", "-bellbot-preview-server", "http://127.0.0.1:9"] + extra
    }

    /// Settings of a paid device with a server that is not reachable: header and card agree (-bellbot-preview-paid sets the card too), the quiet hand-over link and its choice.
    func testSettingsOffersTheParentHandOver() throws {
        let app = XCUIApplication()
        app.launchArguments = settingsArguments()
        app.launch()
        openBilling(app)
        let handOver = app.buttons["settings-handover"]
        XCTAssertTrue(handOver.waitForExistence(timeout: 30))
        XCTAssertFalse(app.staticTexts["購読はまだありません。"].exists)
        shot(app, "6-settings-handover")
        handOver.tap()
        XCTAssertTrue(app.buttons["Appleで引き継ぐ"].waitForExistence(timeout: 10))
        shot(app, "7-settings-handover-choice")
    }

    /// After the choice (the simulator cannot sign in with Apple, so the request's QR and code are placeholders): QR and code both, parent-handover words.
    func testSettingsHandOverShowsQRAndCode() throws {
        let app = XCUIApplication()
        app.launchArguments = settingsArguments(["-bellbot-preview-handover-qr"])
        app.launch()
        openBilling(app)
        XCTAssertTrue(app.images["settings-enrollment-qr"].waitForExistence(timeout: 30) || app.otherElements["settings-enrollment-qr"].exists)
        XCTAssertTrue(app.buttons["親の引き継ぎを完了する"].exists)
        XCTAssertFalse(app.buttons["子端末の登録を完了する"].exists)
        app.swipeUp()
        shot(app, "8a-settings-handover-qr")
        app.swipeUp()
        shot(app, "8b-settings-handover-code-and-buttons")
    }

    /// The old parent's confirmation of a parent-role request (the same sheet the QR read opens).
    func testOldParentApprovalWarnsItStepsDown() throws {
        let app = XCUIApplication()
        app.launchArguments = settingsArguments(["-bellbot-preview-approval-parent"])
        app.launch()
        XCTAssertTrue(app.staticTexts["親の引き継ぎを承認しますか"].waitForExistence(timeout: 30))
        shot(app, "9-old-parent-confirmation")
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
