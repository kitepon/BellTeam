import XCTest
import UIKit

#if !targetEnvironment(macCatalyst)
final class TabletWorkspaceUITests: XCTestCase {
    override func setUpWithError() throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPadの画面試験です。")
        continueAfterFailure = false
    }

    override func tearDown() {
        XCUIDevice.shared.orientation = .portrait
    }

    func testRightProfileSmallImageIsHalfOnIPad() {
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview"]
        app.launch()
        defer { app.terminate() }
        let first = app.buttons["conversation-bot-one"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        first.tap()
        let small = app.buttons["profile-small-avatar"]
        if !small.waitForExistence(timeout: 3) { app.buttons["詳細パネル"].tap() }
        XCTAssertTrue(small.waitForExistence(timeout: 5))
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "iPad右画面の小画像"
        attachment.lifetime = .keepAlways
        add(attachment)
        XCTAssertEqual(small.frame.width, 76, accuracy: 0.5, "iPadの右画面の小画像は76pt")
    }

    func testLandscapeColumnsRotationAndConversationDrafts() {
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview"]
        app.launch()
        let first = app.buttons["conversation-bot-one"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        first.tap()
        let input = app.textViews["message-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        let editor = app.buttons["メンバーを編集"]
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        XCTAssertLessThan(first.frame.maxX, input.frame.minX)
        XCTAssertGreaterThan(editor.frame.minX, input.frame.maxX)
        attach(app, name: "iPad横向きの一覧・会話・詳細")

        input.tap()
        input.typeText("iPadの下書き")
        app.buttons["conversation-bot-two"].tap()
        XCTAssertEqual(input.value as? String ?? "", "")
        first.tap()
        XCTAssertEqual(input.value as? String, "iPadの下書き")

        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertEqual(input.value as? String, "iPadの下書き")
        XCTAssertLessThanOrEqual(input.frame.maxX, app.windows.firstMatch.frame.maxX)
        XCTAssertGreaterThan(input.frame.width, 250)
        attach(app, name: "iPad縦向きの会話")
        app.terminate()
    }

    func testTappingAPathInAMessageOpensTheWorkspacePane() {
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview"]
        app.launch()
        let first = app.buttons["conversation-bot-one"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        first.tap()
        let text = app.descendants(matching: .any)["message-text-p3"].firstMatch
        XCTAssertTrue(text.waitForExistence(timeout: 10))
        let link = text.links.matching(NSPredicate(format: "label CONTAINS %@", "AGENTS.md")).firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 5), "the path in the message is a link")
        link.tap()
        XCTAssertTrue(app.descendants(matching: .any)["conversation-workspace-pane"].firstMatch.waitForExistence(timeout: 10), "tapping the path opens the workspace pane")
    }

    func testWorkspaceIsRememberedPerConversationUntilClosedByHand() {
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview"]
        app.launch()
        let pane = app.descendants(matching: .any)["conversation-workspace-pane"].firstMatch
        let one = app.buttons["conversation-bot-one"], two = app.buttons["conversation-bot-two"]
        XCTAssertTrue(one.waitForExistence(timeout: 10))
        one.tap()
        app.buttons["conversation-workspace"].tap()
        XCTAssertTrue(pane.waitForExistence(timeout: 10))
        // A -> list -> B -> A: A's workspace comes back; B never had one.
        app.buttons["conversation-sidebar"].tap()
        XCTAssertTrue(two.waitForExistence(timeout: 5))
        two.tap()
        XCTAssertFalse(pane.waitForExistence(timeout: 2), "B has no workspace")
        one.tap()
        XCTAssertTrue(pane.waitForExistence(timeout: 10), "A's workspace is restored")
        // Closed by hand: it stays closed on return.
        app.buttons["conversation-workspace"].tap()
        XCTAssertFalse(pane.waitForExistence(timeout: 2))
        two.tap()
        one.tap()
        XCTAssertFalse(pane.waitForExistence(timeout: 2), "a manual close is forgotten")
    }

    func testWorkspaceWideSplitSidebarRoundTripAndRotation() {
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview"]
        app.launch(); defer { app.terminate() }
        let first = app.buttons["conversation-bot-one"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        first.tap()
        let input = app.textViews["message-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))

        app.buttons["conversation-workspace"].tap()
        let pane = app.descendants(matching: .any)["conversation-workspace-pane"].firstMatch
        XCTAssertTrue(pane.waitForExistence(timeout: 10), "S2: the workspace opens in the right pane")
        XCTAssertEqual(app.state, .runningForeground)
        XCTAssertFalse(first.isHittable, "S2: the member list is collapsed")
        let window = app.windows.firstMatch.frame
        XCTAssertEqual(input.frame.maxX / window.width, 0.5, accuracy: 0.12, "S2: chat and workspace split about half and half")
        XCTAssertTrue(app.buttons["ワークスペース"].exists)
        attach(app, name: "iPad幅広ワークスペース")

        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(pane.waitForExistence(timeout: 10))
        XCTAssertEqual(app.state, .runningForeground)
        XCUIDevice.shared.orientation = .landscapeLeft

        app.buttons["conversation-sidebar"].tap()
        XCTAssertTrue(first.waitForExistence(timeout: 5), "S2 -> S0: sidebar.left reopens the member list")
        XCTAssertFalse(pane.waitForExistence(timeout: 2), "S2 -> S0: the workspace closes")
        XCTAssertEqual(app.state, .runningForeground)
    }

    func testWorkspaceOnLongConversationDoesNotHang() throws {
        guard let server = ProcessInfo.processInfo.environment["BELLTEAM_SCROLL_FIXTURE_URL"], let base = URL(string: server) else { throw XCTSkip("会話スクロール用のHTTP fixtureが必要です。") }
        _ = try Data(contentsOf: URL(string: base.absoluteString + "/test/reset?total=1000&failBefore=0")!)
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", server]
        app.launch(); defer { app.terminate() }
        let member = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "ユキ")).firstMatch
        XCTAssertTrue(member.waitForExistence(timeout: 10))
        member.tap()
        XCTAssertTrue(app.textViews["message-input"].waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 3)
        app.buttons["conversation-workspace"].tap()
        let pane = app.descendants(matching: .any)["conversation-workspace-pane"].firstMatch
        XCTAssertTrue(pane.waitForExistence(timeout: 20), "S2 opens on a 1000-message conversation")
        Thread.sleep(forTimeInterval: 5)
        XCTAssertEqual(app.state, .runningForeground)
        XCUIDevice.shared.orientation = .portrait
        Thread.sleep(forTimeInterval: 5)
        XCTAssertEqual(app.state, .runningForeground)
        XCUIDevice.shared.orientation = .landscapeLeft
        attach(app, name: "S2 toolbar")
        app.buttons["conversation-sidebar"].tap()
        Thread.sleep(forTimeInterval: 3)
        XCTAssertEqual(app.state, .runningForeground)
    }

    func testLandscapeInspectorKeepsComposerAboveKeyboard() {
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview"]
        app.launch(); defer { app.terminate() }

        let first = app.buttons["conversation-bot-one"]
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        first.tap()
        let input = app.textViews["message-input"]
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["メンバーを編集"].waitForExistence(timeout: 5), "右の詳細パネルを開いて確認する")

        input.tap()
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        let switcher = keyboard.buttons["emoji"]
        for _ in 0..<4 {
            if keyboard.keys["Q"].exists || keyboard.keys["q"].exists { break }
            XCTAssertTrue(switcher.exists, "英字キーボードへ切り替える")
            let previous = switcher.value as? String ?? ""
            switcher.tap()
            let changed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value != %@", previous), object: switcher)
            _ = XCTWaiter.wait(for: [changed], timeout: 3)
        }
        XCTAssertTrue(keyboard.keys["Q"].exists || keyboard.keys["q"].exists, "英字QWERTYで確認する")
        input.typeText("composer visible")
        let send = app.buttons["送信"]
        XCTAssertTrue(send.isEnabled)
        attach(app, name: "iPad横向き・詳細表示・英字入力中")
        let last = app.descendants(matching: .any)["message-text-p3"].firstMatch
        XCTAssertTrue(last.exists)
        XCTAssertTrue(input.isHittable, "詳細パネルと英字キーボードを開いても入力欄を操作できる")
        XCTAssertTrue(send.isHittable, "詳細パネルと英字キーボードを開いても送信ボタンを操作できる")
        XCTAssertLessThanOrEqual(last.frame.maxY, input.frame.minY - 4, "会話の末尾を入力欄の上に表示する")

        app.buttons["詳細パネル"].tap()
        if !keyboard.exists { input.tap(); XCTAssertTrue(keyboard.waitForExistence(timeout: 5)) }
        attach(app, name: "iPad横向き・詳細なし・キーボード表示後")
        XCTAssertTrue(input.isHittable)
        XCTAssertTrue(send.isHittable)
        XCTAssertLessThanOrEqual(last.frame.maxY, input.frame.minY - 4)

        let hide = keyboard.buttons.matching(NSPredicate(format: "label CONTAINS[c] %@ OR label CONTAINS[c] %@",
                                                          "キーボードを非表示", "Hide keyboard")).firstMatch
        XCTAssertTrue(hide.exists)
        hide.tap()
        let hidden = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: keyboard)
        XCTAssertEqual(XCTWaiter.wait(for: [hidden], timeout: 5), .completed, "キーボードを閉じる")
        input.tap()
        XCTAssertTrue(keyboard.waitForExistence(timeout: 5))
        attach(app, name: "iPad横向き・入力再開")
        XCTAssertTrue(input.isHittable, "入力を再開しても入力欄を操作できる")
        XCTAssertTrue(send.isHittable, "入力を再開しても送信ボタンを操作できる")
        XCTAssertEqual(input.value as? String, "composer visible")
        app.buttons["詳細パネル"].tap()
        XCTAssertTrue(app.buttons["メンバーを編集"].waitForExistence(timeout: 5))
        attach(app, name: "iPad横向き・入力再開後に詳細を開く")
        XCTAssertTrue(input.isHittable)
        XCTAssertTrue(send.isHittable)
        XCTAssertLessThanOrEqual(last.frame.maxY, input.frame.minY - 4)
    }

    func testMemberAndRoomEditorsUseSharedSheets() {
        XCUIDevice.shared.orientation = .landscapeLeft
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview"]
        app.launch()
        let bot = app.buttons["conversation-bot-one"]
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap()
        app.buttons["メンバーを編集"].tap()
        XCTAssertTrue(app.textFields["名前"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["delete-room"].exists)
        app.buttons["キャンセル"].tap()

        app.buttons["conversation-planning"].tap()
        app.buttons["ルームを編集"].tap()
        let deletion = app.buttons["delete-room"]
        app.collectionViews.firstMatch.swipeUp()
        XCTAssertTrue(deletion.waitForExistence(timeout: 5))
        if !deletion.isHittable { app.swipeUp() }
        deletion.tap()
        let confirmation = app.alerts["「計画室」を削除しますか？"]
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        attach(app, name: "iPadの共通ルーム削除確認")
        confirmation.buttons["キャンセル"].tap()
        app.buttons["キャンセル"].tap()
        XCTAssertTrue(app.buttons["conversation-planning"].exists)
        app.terminate()
    }

    private func attach(_ app: XCUIApplication, name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
#endif
