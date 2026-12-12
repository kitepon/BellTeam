import Network
import XCTest

/// A live loopback stand-in for the server's /api/device-roles, so the Settings screens read a real answer (not a dead port) and the post-hand-over refresh runs clean.
private final class RoleServer {
    private let listener: NWListener
    let url: String

    init() throws {
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { _, _, _, _ in
                let body = #"{"entry":"preview","role":"child"}"#
                let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n"
                connection.send(content: Data((head + body).utf8), completion: .contentProcessed { _ in connection.cancel() })
            }
        }
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.start(queue: .global())
        guard ready.wait(timeout: .now() + 10) == .success, let port = listener.port else { throw XCTSkip("loopback server did not start") }
        url = "http://127.0.0.1:\(port.rawValue)"
    }

    deinit { listener.cancel() }
}

/// L4 evidence (contract 1.73, Cecil F6): the cold start of an unregistered, unsubscribed device, walked on a real simulator. PNGs go to /tmp/bellteam-248-evidence.
private extension String { var nilIfEmpty: String? { isEmpty ? nil : self } }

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
        let free = app.descendants(matching: .any)["first-screen-free-period"].firstMatch.frame
        XCTAssertLessThan(free.minY, join.minY)
        XCTAssertLessThan(free.height, 28, "the price/trial line is one line, never wrapped between the buttons (contract 1.75 11.12)")
    }

    private func openBilling(_ app: XCUIApplication) {
        let page = app.buttons["settings-row-billing"]
        for _ in 0..<6 where !page.exists || !page.isHittable { app.swipeUp() }
        XCTAssertTrue(page.waitForExistence(timeout: 30))
        page.tap()
    }

    private func settingsArguments(_ server: RoleServer, _ extra: [String] = []) -> [String] {
        ["-bellbot-preview-paid", "-bellbot-preview-settings", "-bellbot-preview-server", server.url] + extra
    }

    /// Scrolls until the element sits fully between the back button / title and the floating tab bar, so a shot never shows it half hidden.
    private func scrollClear(_ app: XCUIApplication, _ element: XCUIElement) {
        let window = app.windows.firstMatch
        let top = window.frame.minY + 140, bottom = window.frame.maxY - 140
        for _ in 0..<12 {
            let frame = element.frame
            if frame.minY >= top && frame.maxY <= bottom { return }
            let up = frame.maxY > bottom
            window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: up ? 0.7 : 0.4))
                .press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: up ? 0.4 : 0.7)))
        }
        XCTFail("\(element) never came clear of the bars")
    }

    /// Settings of a paid device with a server that is not reachable: header and card agree (-bellbot-preview-paid sets the card too), the quiet hand-over link and its choice.
    func testSettingsOffersTheParentHandOver() throws {
        let server = try RoleServer()
        let app = XCUIApplication()
        app.launchArguments = settingsArguments(server)
        app.launch()
        openBilling(app)
        let handOver = app.buttons["settings-handover"]
        XCTAssertTrue(handOver.waitForExistence(timeout: 30))
        XCTAssertFalse(app.staticTexts["購読はまだありません。"].exists)
        scrollClear(app, handOver)
        shot(app, "6-settings-handover")
        handOver.tap()
        XCTAssertTrue(app.buttons["Appleで引き継ぐ"].waitForExistence(timeout: 10))
        shot(app, "7-settings-handover-choice")
    }

    /// B5 (contract 1.75 11) on a real server built from main: a parent's one button ends the other devices and says how many. Needs a QA server whose URL is in /tmp/bellteam-qa-server.txt (a stub cannot sign for the keyholes).
    func testParentSignsOutOtherDevicesOnARealServer() throws {
        let url = try XCTUnwrap(try? String(contentsOfFile: "/tmp/bellteam-qa-server.txt", encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty, "no QA server")
        let app = XCUIApplication()
        // The settings preview pins a dead server, so the real URL goes in through the saved-server default.
        app.launchArguments = ["-bellbot-preview-paid", "-bellbot.serverURL", url]
        app.launch()
        let tab = app.buttons["設定"].firstMatch
        XCTAssertTrue(tab.waitForExistence(timeout: 60))
        tab.tap()
        openBilling(app)
        let start = app.buttons["この端末から親として始める"].firstMatch
        if start.waitForExistence(timeout: 10) {
            scrollClear(app, start)
            let startY = start.frame.minY
            start.tap()
            XCTAssertTrue(app.staticTexts["この端末を登録しますか？"].waitForExistence(timeout: 10))
            Thread.sleep(forTimeInterval: 1)
            // The popover's button is not under app.popovers here: take the matching element above the card's own button.
            let matches = app.descendants(matching: .any).matching(identifier: "この端末から親として始める").allElementsBoundByIndex
            let target = matches.filter { $0.frame.minY < startY && $0.frame.height > 0 }.first ?? matches.last!
            target.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
        let button = app.buttons["settings-sign-out-others"]
        XCTAssertTrue(button.waitForExistence(timeout: 30))
        scrollClear(app, button)
        shot(app, "10a-sign-out-others-parent")
        button.tap()
        app.buttons["ほかの端末をサインアウト"].firstMatch.tap()
        let result = app.staticTexts["settings-sign-out-others-result"]
        XCTAssertTrue(result.waitForExistence(timeout: 20))
        shot(app, "10b-sign-out-others-result")
        // Another device may or may not be registered: the words name the count or say there was none.
        XCTAssertTrue(result.label == "サインアウトする端末はありませんでした。" || result.label.hasSuffix("台サインアウトしました。"), result.label)
    }

    /// After the choice (the simulator cannot sign in with Apple, so the request's QR is a placeholder): the QR at once, the code on demand, parent-handover words.
    func testSettingsHandOverShowsQRAndCode() throws {
        let server = try RoleServer()
        let app = XCUIApplication()
        app.launchArguments = settingsArguments(server, ["-bellbot-preview-handover-qr"])
        app.launch()
        openBilling(app)
        let qr = app.descendants(matching: .any)["settings-enrollment-qr"].firstMatch
        XCTAssertTrue(qr.waitForExistence(timeout: 30))
        XCTAssertTrue(app.buttons["親の引き継ぎを完了する"].exists)
        XCTAssertFalse(app.buttons["子端末の登録を完了する"].exists)
        scrollClear(app, qr)
        shot(app, "8a-settings-handover-qr")
        // The code is not there until asked for: the button stands under the hand-over guidance.
        XCTAssertTrue(app.staticTexts["child-join-qr-guidance"].exists)
        let generate = app.buttons["child-join-generate-code"]
        scrollClear(app, generate)
        shot(app, "8b-settings-handover-code-and-buttons")
    }

    /// The old parent's confirmation of a parent-role request (the same sheet the QR read opens).
    func testOldParentApprovalWarnsItStepsDown() throws {
        let server = try RoleServer()
        let app = XCUIApplication()
        app.launchArguments = settingsArguments(server, ["-bellbot-preview-approval-parent"])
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
