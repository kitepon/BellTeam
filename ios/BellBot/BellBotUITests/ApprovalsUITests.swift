import XCTest

/// The 決裁箱 screens on the app's own preview decisions (`-bellbot-preview-approvals-live`, two waiting). No server, no Approval Box.
/// Screenshots are kept as attachments (iphone-approvals-*).
@MainActor
final class ApprovalsUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }

    /// The entry shows the waiting count, the list opens, and an answered decision leaves the list.
    func testListAnswerAndEntry() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの画面を確かめる試験です。")
        let app = launch()
        let entry = element(app, "open-approvals")
        XCTAssertTrue(entry.waitForExistence(timeout: 10))
        XCTAssertEqual(entry.label, "決裁箱、回答待ち2件")
        shot(app, "01-entry")
        entry.tap()
        let cards = app.descendants(matching: .any).matching(identifier: "approval-card")
        XCTAssertTrue(cards.firstMatch.waitForExistence(timeout: 10))
        XCTAssertEqual(cards.count, 2)
        shot(app, "02-list")

        cards.element(boundBy: 0).tap()
        XCTAssertTrue(element(app, "approval-detail").waitForExistence(timeout: 5))
        app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "はい")).firstMatch.tap()
        XCTAssertTrue(element(app, "approval-confirm").waitForExistence(timeout: 5))
        element(app, "approval-confirm").tap()
        let note = element(app, "approval-note")
        XCTAssertTrue(note.waitForExistence(timeout: 8))
        let said = [note.label, note.value as? String ?? ""].joined()
        XCTAssertTrue(said.contains("届きました"), said)
        shot(app, "03-answered")
        app.buttons["閉じる"].firstMatch.tap()
        XCTAssertTrue(cards.element(boundBy: 1).waitForNonExistence(timeout: 5), "答えた決裁は待ちの一覧から消える")
        XCTAssertEqual(cards.count, 1)
        shot(app, "04-list-after")
    }

    /// iPad: the entry sits at the top of the left menu, the list fills the detail column and a decision opens with its 工程とのつながり.
    /// Three columns need 1360pt of detail column (the Mac window); an iPad beside its sidebar stays under it and shows the sheet.
    func testPadEntryListAndDetail() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPadの画面を確かめる試験です。")
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = launch()
        // The sidebar's own identifier covers its children, so the pinned row is found by its label.
        let entry = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "決裁箱、")).firstMatch
        XCTAssertTrue(entry.waitForExistence(timeout: 10))
        XCTAssertEqual(entry.label, "決裁箱、あなたの回答を待っています、2")
        entry.tap()
        let cards = app.descendants(matching: .any).matching(identifier: "approval-card")
        XCTAssertTrue(cards.firstMatch.waitForExistence(timeout: 10))
        XCTAssertEqual(cards.count, 2)
        shot(app, "pad-01-list")
        cards.element(boundBy: 0).tap()
        XCTAssertTrue(element(app, "approval-detail").waitForExistence(timeout: 5))
        XCTAssertTrue(element(app, "approval-chain").waitForExistence(timeout: 5))
        shot(app, "pad-02-detail")
    }

    private func launch() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-approvals-live"]
        app.launch()
        return app
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    private func shot(_ app: XCUIApplication, _ name: String) {
        Thread.sleep(forTimeInterval: 1.2)
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "iphone-approvals-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}

/// Copy and quote (screen-spec): a tap on card text opens the card, a long press selects; チャットを開く quotes once. Needs no fixture server.
@MainActor
final class ApprovalsCopyUITests: XCTestCase {
    /// Copy and quote (screen-spec): a tap on card text opens the card, a long press selects; チャットを開く quotes once.
    func testCopyAndQuote() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの画面を確かめる試験です。")
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-approvals-live", "-bellbot-open-approvals"]
        app.launch()
        let card = app.descendants(matching: .any).matching(identifier: "approval-card").element(boundBy: 0)
        XCTAssertTrue(card.waitForExistence(timeout: 10))
        settle()
        let title = card.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: 60, dy: 80))
        let copy = app.menuItems["コピー"]
        title.press(forDuration: 1.2)
        XCTAssertTrue(copy.waitForExistence(timeout: 5), "長押しは選択")
        XCTAssertFalse(element(app, "approval-detail").exists, "長押しではカードを開かない")
        settle(); shot(app, "copy-01-card-selection")
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85)).tap()
        settle()
        title.tap()
        XCTAssertTrue(element(app, "approval-detail").waitForExistence(timeout: 5), "文字の上の普通のタップはカードを開く")
        settle(); shot(app, "copy-02-detail")
        let option = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "はい")).firstMatch
        option.press(forDuration: 1.2)
        XCTAssertTrue(app.buttons["コピー"].waitForExistence(timeout: 5))
        XCTAssertFalse(element(app, "approval-confirm").exists, "長押しで選択肢を選ばない")
        settle(); shot(app, "copy-03-option-menu")
        app.buttons["コピー"].tap()
        app.buttons["閉じる"].firstMatch.tap()

        let chat = element(app, "approval-card-chat")
        XCTAssertTrue(chat.waitForExistence(timeout: 5))
        chat.tap()
        let input = element(app, "message-input")
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        settle(); shot(app, "copy-04-quoted")
        let first = input.value as? String ?? ""
        XCTAssertTrue(first.hasPrefix("> 決裁箱「"), first)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        element(app, "open-approvals").tap()
        element(app, "approval-card-chat").tap()
        XCTAssertTrue(input.waitForExistence(timeout: 8))
        settle()
        XCTAssertEqual(input.value as? String, first, "引用は1回だけ")
    }

    private func element(_ app: XCUIApplication, _ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }
    private func settle() { Thread.sleep(forTimeInterval: 1.2) }

    private func shot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "iphone-approvals-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
