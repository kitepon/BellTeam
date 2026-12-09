import XCTest

/// iPhone and iPad: every stage of the AI login (docs/architecture/modules/apple/requests-and-auth.md 状態機械) against
/// test/helpers/harness-auth-server.mjs (BELLTEAM_AUTH_SMOKE_URL). Screenshots are kept as attachments (auth-*).
@MainActor
final class AuthStatesUITests: XCTestCase {
    private var server = ""

    override func setUp() async throws {
        continueAfterFailure = false
        server = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_AUTH_SMOKE_URL"],
                               "test/helpers/harness-auth-server.mjsの起動が必要です。")
        _ = try await fixtureCall(server: server, path: "/test/reset?accounts=signedout")
        _ = try await fixtureCall(server: server, path: "/test/claude?slot=1st&state=paste&delay=4000")
    }

    /// The 11-11 case: the server waits for the code, so the row and the screen must say so, never 「認証済み」.
    func testEveryStageIsShownPlainly() async throws {
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", server] + fixtureLaunchArguments(server: server)
        app.launch()
        allowLocalNetworkAlertIfShown()
        defer { app.terminate() }
        let settings = app.buttons["設定"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 30))
        settings.tap()
        // iPhone shows the row as a button; the iPad split view shows it as a selectable cell.
        let aiRow = app.descendants(matching: .any)["settings-row-ai"].firstMatch
        XCTAssertTrue(aiRow.waitForExistence(timeout: 10))
        aiRow.tap()
        let first = app.buttons["harness-auth-claude-1st"]
        XCTAssertTrue(scrollTo(first, in: app))
        XCTAssertTrue(waitLabel(first, contains: "コード待ち"), first.label)
        XCTAssertFalse(first.label.contains("認証済み"))
        XCTAssertTrue(waitLabel(app.buttons["harness-auth-claude-2nd"], contains: "ログインが必要"))
        shot(app, "list-code-waiting-and-signed-out")

        first.tap()
        let status = app.staticTexts["harness-auth-status"]
        XCTAssertTrue(waitLabel(status, contains: "まだ終わっていません。公式サイトに表示された認証コード"), status.label)
        XCTAssertTrue(app.buttons["harness-auth-cancel"].exists, "サーバーの端末が開いていれば、開き直した画面でもやめられる")
        XCTAssertFalse(app.buttons["harness-auth-start"].exists, "コード待ちの間は「やめる」だけ。始め直す入口は出さない")
        XCTAssertFalse(app.buttons["harness-auth-refresh"].exists, "読めている間は「状態を更新」を出さない")
        shot(app, "1-waiting-code")

        let field = app.secureTextFields["harness-auth-input"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        _ = app.keyboards.firstMatch.waitForExistence(timeout: 5)
        field.typeText("UI-TEST-CODE")
        app.buttons["harness-auth-submit"].tap()
        XCTAssertTrue(waitLabel(status, contains: "認証コードを送っています。"))
        shot(app, "2-sending-code")
        XCTAssertTrue(waitLabel(status, contains: "公式の応答を待っています。", timeout: 10))
        shot(app, "3-confirming")

        _ = try await fixtureCall(server: server, path: "/test/claude?slot=1st&state=done")
        XCTAssertTrue(waitLabel(status, contains: "認証済みです。", timeout: 10), "待っている間は3秒ごとに読み直す")
        XCTAssertFalse(app.buttons["harness-auth-cancel"].exists)
        shot(app, "4-done")

        // 認証済みの画面は読み直さず「状態を更新」も無い。開き直すと新しい状態を読む。
        XCTAssertFalse(app.buttons["harness-auth-refresh"].exists)
        _ = try await fixtureCall(server: server, path: "/test/claude?slot=1st&state=failed")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(scrollTo(first, in: app))
        first.tap()
        XCTAssertTrue(waitLabel(status, contains: "認証できませんでした。理由：認証の状態を確かめられませんでした"))
        XCTAssertFalse(app.staticTexts["ログインの案内を取得できません"].exists, "状態を見ただけの時はAitermの案内を出さない")
        shot(app, "5-failed")

        // 失敗の画面には「状態を更新」がある。
        _ = try await fixtureCall(server: server, path: "/test/claude?slot=1st&state=blocked")
        app.buttons["harness-auth-refresh"].tap()
        XCTAssertTrue(waitLabel(status, contains: "ログインし直してください。"))
        XCTAssertEqual(app.buttons["harness-auth-start"].label, "認証する")
        shot(app, "6-needs-login")
    }

    func testClaudeResetConfirmsAndUpdatesOnlyTheSelectedAccount() async throws {
        _ = try await fixtureCall(server: server, path: "/test/reset?accounts=reset")
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", server] + fixtureLaunchArguments(server: server)
        app.launch()
        allowLocalNetworkAlertIfShown()
        defer { app.terminate() }
        let settings = app.buttons["設定"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 30))
        settings.tap()
        let aiRow = UIDevice.current.userInterfaceIdiom == .pad
            ? app.cells.containing(.staticText, identifier: "settings-row-ai").firstMatch
            : app.buttons["settings-row-ai"]
        XCTAssertTrue(aiRow.waitForExistence(timeout: 10))
        aiRow.tap()
        let reset = app.buttons["claude-limit-reset-2nd"]
        XCTAssertTrue(scrollTo(reset, in: app))
        XCTAssertFalse(app.buttons["claude-limit-reset-1st"].exists)

        reset.tap()
        let confirmation = app.alerts["Claude のリセットを反映しますか？"]
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        XCTAssertTrue(confirmation.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "second@example.com")).firstMatch.exists)
        confirmation.buttons["やめる"].tap()
        let path = "/api/accounts/claude/2nd/limits/reset"
        let cancelled = try await fixtureCall(server: server, path: "/test/proof")
        let cancelledRequests = try XCTUnwrap(cancelled["requests"] as? [[String: Any]])
        XCTAssertFalse(cancelledRequests.contains { ($0["path"] as? String) == path })

        reset.tap()
        confirmation.buttons["リセットを反映"].tap()
        let result = app.staticTexts["claude-limit-reset-result-2nd"]
        XCTAssertTrue(waitLabel(result, contains: "利用制限を解除しました"))
        XCTAssertTrue(reset.waitForNonExistence(timeout: 5))
        let proof = try await fixtureCall(server: server, path: "/test/proof")
        let requests = try XCTUnwrap(proof["requests"] as? [[String: Any]])
        let writes = requests.filter { ($0["path"] as? String) == path }
        XCTAssertEqual(writes.count, 1)
        XCTAssertEqual(writes.first?["exact"] as? Bool, true)
        XCTAssertTrue(requests.contains { ($0["path"] as? String) == "/api/accounts" && ($0["exact"] as? Bool) == true })
        XCTAssertEqual(writes.first?["body"] as? [String: [[String: String]]],
                       ["observedLimits": [["scope": "sonnet", "limitId": "fixture-second"]]])

        for id in ["codex-limit-1st-all", "grok-limit-1st-all", "cursor-limit-1st-other_models:cursor-smart"] {
            XCTAssertTrue(scrollTo(app.staticTexts[id], in: app), id)
        }
        let antigravity = app.buttons["antigravity-limit-reset-1st"]
        XCTAssertTrue(scrollTo(antigravity, in: app))
        XCTAssertTrue(app.staticTexts["antigravity-limit-1st-all"].exists)
        XCTAssertTrue(waitLabel(app.staticTexts["antigravity-limit-1st-third_party"], contains: "解除時刻不明"))
        shot(app, "antigravity-limit")
        antigravity.tap()
        let second = app.alerts["Antigravity のリセットを反映しますか？"]
        XCTAssertTrue(second.waitForExistence(timeout: 5))
        shot(app, "antigravity-confirm")
        second.buttons["リセットを反映"].tap()
        XCTAssertTrue(waitLabel(app.staticTexts["antigravity-limit-reset-result-1st"], contains: "利用制限を解除しました"))
        XCTAssertTrue(antigravity.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["antigravity-limit-1st-all"].exists)
        XCTAssertFalse(app.staticTexts["antigravity-limit-1st-third_party"].exists)
        let after = try await fixtureCall(server: server, path: "/test/proof")
        let sent = try XCTUnwrap(after["requests"] as? [[String: Any]]).filter { ($0["path"] as? String) == "/api/accounts/antigravity/1st/limits/reset" }
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(sent.first?["exact"] as? Bool, true)
        XCTAssertEqual(sent.first?["body"] as? [String: [[String: String]]], ["observedLimits": [
            ["scope": "all", "limitId": "fixture-antigravity"],
            ["scope": "third_party", "limitId": "fixture-third-party"],
        ]])
        let active = app.descendants(matching: .any)["fallback-active-step"].firstMatch
        XCTAssertTrue(scrollTo(active, in: app))
        XCTAssertTrue(active.label.contains("cursor-available"), active.label)
        shot(app, "fallback-active-step")
    }

    private func waitLabel(_ element: XCUIElement, contains text: String, timeout: TimeInterval = 8) -> Bool {
        let shown = NSPredicate(format: "label CONTAINS %@", text)
        return XCTWaiter.wait(for: [XCTNSPredicateExpectation(predicate: shown, object: element)], timeout: timeout) == .completed
    }

    private func scrollTo(_ element: XCUIElement, in app: XCUIApplication) -> Bool {
        for _ in 0..<8 {
            if element.waitForExistence(timeout: 1) && element.isHittable { return true }
            app.swipeUp()
        }
        return element.exists
    }

    private func shot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "\(UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone")-auth-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
