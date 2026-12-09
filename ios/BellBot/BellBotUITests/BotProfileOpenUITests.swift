import XCTest

/// Regression (p01, 2026-12-09): the Bot profile (詳細 in a conversation) opens on iPhone in Japanese and after a live language pick.
/// Fixture: `test/helpers/conversation-reply-server.mjs` (BELLTEAM_REPLY_FIXTURE_URL).
final class BotProfileOpenUITests: XCTestCase {
    private func launch(_ languageArguments: [String]) throws -> XCUIApplication {
        continueAfterFailure = false
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhone only")
        let server = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_REPLY_FIXTURE_URL"], "fixture required")
        _ = try Data(contentsOf: try XCTUnwrap(URL(string: server + "/test/reset")))
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", server] + languageArguments
        app.launch()
        return app
    }

    private func openProfile(_ app: XCUIApplication, name: String) {
        let member = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "ユキ")).firstMatch
        XCTAssertTrue(member.waitForExistence(timeout: 15))
        member.tap()
        let detail = app.buttons["conversation-detail"]
        XCTAssertTrue(detail.waitForExistence(timeout: 10), "詳細 button missing")
        detail.tap()
        let close = app.buttons["conversation-detail-close"]
        let shot = XCTAttachment(screenshot: app.screenshot()); shot.name = name; shot.lifetime = .keepAlways; add(shot)
        XCTAssertTrue(close.waitForExistence(timeout: 8), "Bot profile did not open")
        try? FileManager.default.createDirectory(atPath: "/tmp/bellteam-p01-evidence", withIntermediateDirectories: true)
        try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "/tmp/bellteam-p01-evidence/\(name).png"))
        sleep(2)
        XCTAssertTrue(close.exists, "Bot profile closed by itself")
        close.tap()
    }

    func testProfileOpensInJapanese() throws {
        openProfile(try launch(["-AppleLanguages", "(ja)"]), name: "profile-ja")
    }

    func testProfileOpensInEnglish() throws {
        openProfile(try launch(["-AppleLanguages", "(en)", "-bellteam.appLanguage", "en"]), name: "profile-en")
    }
}
