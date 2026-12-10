import XCTest
import UIKit

@MainActor
final class ProfileTerminalUITests: XCTestCase {
    func testPhoneSearchProfileAndVisibleScreenPolling() async throws {
        continueAfterFailure = false
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの詳細画面を確認する試験です。")
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        let search = app.textFields["メンバーとルームを探す"]
        XCTAssertTrue(search.waitForExistence(timeout: 10))
        search.tap(); search.typeText("zzz")
        XCTAssertTrue(app.buttons["検索を消去"].waitForExistence(timeout: 5))
        app.buttons["検索を消去"].tap()
        XCTAssertFalse(app.buttons["検索を消去"].exists)
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 5))

        bot.tap()
        app.buttons["詳細"].tap()
        let effort = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "で動きます")).firstMatch
        XCTAssertTrue(effort.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["担当する仕事"].exists)
        XCTAssertTrue(app.buttons["Botの画面を見る"].exists)
        let profileImage = XCTAttachment(screenshot: app.screenshot())
        profileImage.name = "iPhoneのプロフィール"
        profileImage.lifetime = .keepAlways
        add(profileImage)

        app.buttons["Botの画面を見る"].tap()
        let screen = app.textViews["bot-screen-text"]
        XCTAssertTrue(screen.waitForExistence(timeout: 5))
        XCTAssertTrue((screen.value as? String ?? "").contains("履歴の最初の行"))
        let change = try XCTUnwrap(URL(string: url + "/test/append-screen"))
        let (_, changed) = try await URLSession.shared.data(from: change)
        XCTAssertEqual((changed as? HTTPURLResponse)?.statusCode, 200)
        let updated = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value CONTAINS %@", "追加された一行"), object: screen)
        XCTAssertEqual(XCTWaiter.wait(for: [updated], timeout: 5), .completed)
        let content = screen.value as? String ?? ""
        XCTAssertEqual(content.components(separatedBy: "履歴の最初の行").count - 1, 1,
                       "同じ画面snapshotを毎秒重複して蓄積しない")
        let reads = try await screenReads(url)
        XCTAssertFalse(reads.isEmpty)
        XCTAssertEqual(reads.first?["history"] as? String, "1", "開いた最初の1回だけ全履歴を取る")
        // fixtureはhistory無しをJSONのnullで返す（NSNull）。
        XCTAssertTrue(reads.dropFirst().allSatisfy { $0["history"] == nil || $0["history"] is NSNull }, "以後は画面末尾だけを取る")
        XCTAssertTrue(app.buttons["close-bot-screen"].exists)
        app.buttons["close-bot-screen"].tap()
        try await Task.sleep(for: .seconds(1.2))
        let afterClose = try await screenReadCount(url)
        try await Task.sleep(for: .seconds(1.3))
        let settled = try await screenReadCount(url)
        XCTAssertEqual(settled, afterClose, "閉じた画面を更新しない")
    }

    /// 「固定」スイッチ（a316）: 既存メンバーの編集画面に出て、切り替えて保存すると変えた時だけPATCHに載る。
    func testPhoneConfigurationLockSwitchSavesOnlyWhenChanged() async throws {
        continueAfterFailure = false
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneのメンバー編集試験です。")
        let server = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_MEMBER_EDITOR_SMOKE_URL"],
                                   "test/helpers/member-editor-server.mjsの起動が必要です。")
        let base = try XCTUnwrap(URL(string: server))
        _ = try await URLSession.shared.data(from: base.appending(path: "test/release-models"))
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", server]
        app.launch()
        defer { app.terminate() }
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap()
        app.buttons["詳細"].tap()
        app.buttons["メンバーを編集"].tap()
        let lock = app.switches["ai-configuration-lock-toggle"]
        for _ in 0..<6 where !lock.exists || lock.frame.midY > app.frame.height * 0.7 { app.swipeUp() }
        XCTAssertTrue(lock.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertEqual(lock.value as? String, "0")
        let off = XCTAttachment(screenshot: app.screenshot())
        off.name = "iPhone-固定-オフ"; off.lifetime = .keepAlways; add(off)
        lock.coordinate(withNormalizedOffset: CGVector(dx: 0.92, dy: 0.5)).tap()
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "1"), object: lock)], timeout: 5), .completed)
        let on = XCTAttachment(screenshot: app.screenshot())
        on.name = "iPhone-固定-オン"; on.lifetime = .keepAlways; add(on)
        app.buttons["save-member"].tap()
        XCTAssertTrue(app.buttons["save-member"].waitForNonExistence(timeout: 8))
        let (data, _) = try await URLSession.shared.data(from: base.appending(path: "test/proof"))
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let body = try XCTUnwrap((proof["saves"] as? [[String: Any]])?.last?["body"] as? [String: Any])
        XCTAssertEqual(body["configurationLocked"] as? Bool, true)
        // 保存後に開き直すと、本体の返した値（固定中）で出る。
        app.buttons["メンバーを編集"].tap()
        for _ in 0..<6 where !lock.exists || lock.frame.midY > app.frame.height * 0.7 { app.swipeUp() }
        XCTAssertTrue(lock.waitForExistence(timeout: 5))
        XCTAssertEqual(lock.value as? String, "1")
    }

    func testPhoneMemberEffortResetsOnHarnessChangeAndSavesExplicitMedium() async throws {
        continueAfterFailure = false
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhone member editor")
        guard let server = ProcessInfo.processInfo.environment["BELLTEAM_MEMBER_EFFORT_SMOKE_URL"] else {
            throw XCTSkip("Start member-editor-server.mjs with --effort-scenario")
        }
        let base = try XCTUnwrap(URL(string: server))
        _ = try await URLSession.shared.data(from: base.appending(path: "test/release-models"))
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", server]
        app.launch()
        defer { app.terminate() }

        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        let list = app.scrollViews.firstMatch
        list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
            .press(forDuration: 0.05, thenDragTo: list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)))
        bot.tap()
        app.buttons["詳細"].tap()
        XCTAssertTrue(profileLabel(containing: "gpt-6.2-sol").waitForExistence(timeout: 5))

        func profileLabel(containing text: String) -> XCUIElement {
            app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
        }

        let edit = app.buttons["メンバーを編集"]
        let harness = app.buttons["member-harness-picker"]
        let model = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "モデル、")).firstMatch
        let effort = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "思考の深さ、")).firstMatch
        let save = app.buttons["save-member"]

        func openEditor(modelLabel: String) {
            edit.tap()
            let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.74))
            let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.44))
            for _ in 0..<6 {
                if harness.exists, harness.frame.midY < app.frame.height * 0.60 { break }
                start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0)
            }
            XCTAssertTrue(harness.isHittable && model.isHittable && effort.isHittable, app.debugDescription)
            let loaded = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == %@", "モデル、" + modelLabel), object: model)
            XCTAssertEqual(XCTWaiter.wait(for: [loaded], timeout: 5), .completed)
        }

        func select(_ picker: XCUIElement, _ option: String) {
            picker.tap()
            app.buttons[option].tap()
        }

        func verifySaved(_ expected: String, count: Int) async throws {
            let (data, _) = try await URLSession.shared.data(from: base.appending(path: "test/proof"))
            let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let saves = try XCTUnwrap(proof["saves"] as? [[String: Any]])
            XCTAssertEqual(saves.count, count)
            let body = try XCTUnwrap(saves.last?["body"] as? [String: Any])
            XCTAssertEqual(body["harness"] as? String, "claude")
            XCTAssertEqual(body["model"] as? String, "sonnet")
            XCTAssertEqual(body["reasoningEffort"] as? String, expected)
            let reads = try XCTUnwrap(proof["botListReads"] as? [[String: Any]])
            let bots = try XCTUnwrap(reads.last?["bots"] as? [[String: Any]])
            XCTAssertEqual(bots.first?["reasoningEffort"] as? String, expected)
        }

        openEditor(modelLabel: "GPT-6.2 Sol")
        XCTAssertEqual(harness.label, "CLI、Codex")
        XCTAssertEqual(effort.label, "思考の深さ、中")
        select(harness, "Claude")
        XCTAssertEqual(model.label, "モデル、CLIの既定")
        XCTAssertEqual(effort.label, "思考の深さ、CLIの既定")
        select(model, "Sonnet")
        XCTAssertEqual(effort.label, "思考の深さ、CLIの既定")
        save.tap()
        XCTAssertTrue(save.waitForNonExistence(timeout: 8))
        try await verifySaved("", count: 1)
        XCTAssertTrue(profileLabel(containing: "思考の深さはCLIの既定で動きます").waitForExistence(timeout: 5))

        openEditor(modelLabel: "Sonnet")
        XCTAssertEqual(effort.label, "思考の深さ、CLIの既定")
        select(effort, "中")
        XCTAssertEqual(effort.label, "思考の深さ、中")
        save.tap()
        XCTAssertTrue(save.waitForNonExistence(timeout: 8))
        try await verifySaved("medium", count: 2)
        XCTAssertTrue(profileLabel(containing: "思考の深さ 中").waitForExistence(timeout: 5))

        openEditor(modelLabel: "Sonnet")
        XCTAssertEqual(effort.label, "思考の深さ、中")
    }

    /// 画面の取得が失敗しても毎秒の更新は止まらず、次の200で表示が戻る。
    func testPhoneScreenPollingResumesAfterFailures() async throws {
        continueAfterFailure = false
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの詳細画面を確認する試験です。")
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap()
        app.buttons["詳細"].tap()
        XCTAssertTrue(app.buttons["Botの画面を見る"].waitForExistence(timeout: 5))
        app.buttons["Botの画面を見る"].tap()
        let screen = app.textViews["bot-screen-text"]
        XCTAssertTrue(screen.waitForExistence(timeout: 5))
        for path in ["/test/screen-fail?count=3", "/test/append-screen"] {
            let (_, response) = try await URLSession.shared.data(from: try XCTUnwrap(URL(string: url + path)))
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        }
        let before = try await screenReadCount(url)
        let updated = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value CONTAINS %@", "追加された一行"), object: screen)
        XCTAssertEqual(XCTWaiter.wait(for: [updated], timeout: 10), .completed, "失敗の後の200で画面が更新される")
        let after = try await screenReadCount(url)
        XCTAssertGreaterThanOrEqual(after - before, 4, "3回の失敗の後も毎秒の取得を続けた")
    }

    func testPhoneLongHistoryRequestsHistoryAndCapturesScreen() async throws {
        // 1万行fixtureでhistory=1の要求と画面取得を確認する。端末本文の行数・最終行はこの試験では照合しない。
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの長いBOT画面を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let long = try XCTUnwrap(URL(string: url + "/test/long-history"))
        let (_, changed) = try await URLSession.shared.data(from: long)
        XCTAssertEqual((changed as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url, "-bellbot-preview-chat"]
        app.launch()
        defer { app.terminate() }
        app.buttons["詳細"].tap()
        app.buttons["Botの画面を見る"].tap()
        try await Task.sleep(for: .seconds(1.5))
        let reads = try await screenReads(url)
        XCTAssertFalse(reads.isEmpty)
        XCTAssertEqual(reads.first?["history"] as? String, "1")
        let capture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        capture.name = "1万行のBOT画面"
        capture.lifetime = .keepAlways
        add(capture)
    }

    /// Screenshots only (apple parity batch 1): the restart button waits with 再起動しています… and then the success note shows.
    func testShotsRestartProgressAndSuccess() async throws {
        continueAfterFailure = false
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの詳細画面を確認する試験です。")
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let (_, delayed) = try await URLSession.shared.data(from: try XCTUnwrap(URL(string: url + "/test/restart-delay?ms=5000")))
        XCTAssertEqual((delayed as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        // -bellbot-preview-reporting connects the billing store; without it the restart is refused before it is sent.
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal", "-bellbot-preview-reporting",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap()
        app.buttons["詳細"].tap()
        let restart = app.buttons["会話セッションを再起動"]
        XCTAssertTrue(restart.waitForExistence(timeout: 5))
        restart.tap()
        let waiting = app.buttons["再起動しています…"]
        XCTAssertTrue(waiting.waitForExistence(timeout: 3))
        XCTAssertFalse(waiting.isEnabled)
        shot(app, "restart-in-progress")
        XCTAssertTrue(app.staticTexts["会話を再起動しました。"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["会話セッションを再起動"].isEnabled)
        shot(app, "restart-success")
    }

    func testOldProfileSchemaKeepsTextSaveAndDisablesNewImageEditing() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの旧サーバー表示を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let legacy = try XCTUnwrap(URL(string: url + "/test/legacy-profile"))
        let (_, changed) = try await URLSession.shared.data(from: legacy)
        XCTAssertEqual((changed as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap(); app.buttons["詳細"].tap()
        app.buttons["profile-large-avatar"].tap()
        XCTAssertTrue(app.buttons["profile-image-change"].exists)
        app.buttons["profile-image-adjust"].tap()
        XCTAssertTrue(app.staticTexts["画像の独立編集はサーバー更新後に利用できます。"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["profile-image-change"].isEnabled)
        XCTAssertFalse(app.buttons["profile-image-adjust"].isEnabled)
        app.buttons["profile-image-close"].tap()
        app.buttons["メンバーを編集"].tap()
        XCTAssertFalse(app.buttons["大画像を変更"].exists)
        XCTAssertFalse(app.buttons["小画像を変更"].exists)
        XCTAssertTrue(app.buttons["save-member"].isEnabled, "画像schemaが旧版でも文面は保存できる")
        let count = try await screenReadCount(url)
        XCTAssertEqual(count, 0)
    }

    func testPhoneAvatarSheetShowsCurrentImagesWithoutReloadingOnOpen() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの画像操作シートを確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let delay = try XCTUnwrap(URL(string: url + "/test/delay-profile?ms=4500"))
        let (_, delayed) = try await URLSession.shared.data(from: delay)
        XCTAssertEqual((delayed as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap(); app.buttons["詳細"].tap()
        app.buttons["profile-small-avatar"].tap()
        let smallPreview = app.descendants(matching: .any)
            .matching(identifier: "profile-image-preview-small").firstMatch
        XCTAssertTrue(smallPreview.waitForExistence(timeout: 5))
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label == %@", "現在の小画像"), object: smallPreview)], timeout: 5), .completed)
        let change = app.buttons["profile-image-change"]
        let adjust = app.buttons["profile-image-adjust"]
        XCTAssertTrue(change.isEnabled)
        XCTAssertTrue(adjust.isEnabled)
        let changeY = change.frame.minY
        let adjustY = adjust.frame.minY
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (beforeData, _) = try await URLSession.shared.data(from: proofURL)
        let before = try XCTUnwrap(JSONSerialization.jsonObject(with: beforeData) as? [String: Any])
        let beforeReads = try XCTUnwrap(before["reads"] as? [[String: Any]])
        XCTAssertEqual(beforeReads.filter { $0["path"] as? String == "/api/bots/bot-one" }.count, 0,
                       "操作シートを開くだけでは完全な画像設定を取得しない")

        adjust.tap()
        XCTAssertTrue(smallPreview.exists, "編集用GET待ちでも現在画像を残す")
        XCTAssertEqual(change.frame.minY, changeY, accuracy: 1)
        XCTAssertEqual(adjust.frame.minY, adjustY, accuracy: 1)
        XCTAssertTrue(app.sliders["アバター画像の拡大・縮小"].waitForExistence(timeout: 8))
        app.buttons["キャンセル"].tap()
        app.buttons["profile-large-avatar"].tap()
        let largePreview = app.descendants(matching: .any)
            .matching(identifier: "profile-image-preview-large").firstMatch
        XCTAssertTrue(largePreview.waitForExistence(timeout: 5))
        XCTAssertEqual(XCTWaiter.wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "label == %@", "現在の大画像"), object: largePreview)], timeout: 5), .completed)
        XCTAssertTrue(app.buttons["profile-image-change"].exists)
        XCTAssertTrue(app.buttons["profile-image-adjust"].exists)
        app.buttons["profile-image-close"].tap()
        let (afterData, _) = try await URLSession.shared.data(from: proofURL)
        let after = try XCTUnwrap(JSONSerialization.jsonObject(with: afterData) as? [String: Any])
        let reads = try XCTUnwrap(after["reads"] as? [[String: Any]])
        XCTAssertEqual(reads.filter { $0["path"] as? String == "/api/bots/bot-one" }.count, 1,
                       "調整を選んだ時にだけ完全なsource/cropを読む")
        XCTAssertEqual((after["writes"] as? [[String: Any]])?.count, 0,
                       "シートを開いて取消すだけではPATCHしない")
    }

    func testPhoneCropEditorKeepsAdjustmentAcrossBotRefresh() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの画像調整を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        func proof() async throws -> [String: Any] {
            let target = try XCTUnwrap(URL(string: url + "/test/proof"))
            let (data, _) = try await URLSession.shared.data(from: target)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url, "-bellbot-preview-events"]
        app.launch()
        defer { app.terminate() }
        var subscribed = false
        for _ in 0..<30 {
            let state = try await proof()
            if state["subscribers"] as? Int == 1 { subscribed = true; break }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertTrue(subscribed)
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap(); app.buttons["詳細"].tap()
        app.buttons["profile-small-avatar"].tap()
        app.buttons["profile-image-adjust"].tap()
        let slider = app.sliders["アバター画像の拡大・縮小"]
        XCTAssertTrue(slider.waitForExistence(timeout: 5))
        let initial = slider.value as? String
        slider.adjust(toNormalizedSliderPosition: 0.75)
        let adjusted = slider.value as? String
        XCTAssertNotEqual(adjusted, initial)
        let beforeState = try await proof()
        let before = beforeState["botListReads"] as? Int ?? 0
        let refresh = try XCTUnwrap(URL(string: url + "/test/refresh-bot"))
        let (_, response) = try await URLSession.shared.data(from: refresh)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        var afterReads = before
        for _ in 0..<30 {
            let state = try await proof()
            afterReads = state["botListReads"] as? Int ?? 0
            if afterReads > before { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertGreaterThan(afterReads, before)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertTrue(slider.exists, "Bot更新後も画像調整画面が残る")
        XCTAssertEqual(slider.value as? String, adjusted, "Bot更新後も調整位置を保つ")
#if !targetEnvironment(macCatalyst)
        XCUIDevice.shared.press(.home)
#endif
        app.activate()
        XCTAssertTrue(slider.waitForExistence(timeout: 5), "前面復帰後も画像調整画面が残る")
        XCTAssertEqual(slider.value as? String, adjusted, "前面復帰後も調整位置を保つ")
        app.buttons["キャンセル"].tap()
        app.buttons["profile-small-avatar"].tap()
        app.buttons["profile-image-adjust"].tap()
        let reopenedSlider = app.sliders["アバター画像の拡大・縮小"]
        XCTAssertTrue(reopenedSlider.waitForExistence(timeout: 5))
        XCTAssertEqual(reopenedSlider.value as? String, initial,
                       "明示キャンセル後の新しい編集には前回の未保存調整を持ち込まない")
    }

    func testPhoneChosenPhotoSurvivesBotRefreshBeforeUse() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの写真選択を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        func proof() async throws -> [String: Any] {
            let (data, _) = try await URLSession.shared.data(from: proofURL)
            return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        }
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url, "-bellbot-preview-events"]
        app.launch()
        defer { app.terminate() }
        var subscribed = false
        for _ in 0..<30 {
            if try await proof()["subscribers"] as? Int == 1 { subscribed = true; break }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertTrue(subscribed)
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap(); app.buttons["詳細"].tap()
        app.buttons["profile-small-avatar"].tap()
        app.buttons["profile-image-change"].tap()
        let firstPhoto = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
        XCTAssertTrue(firstPhoto.waitForExistence(timeout: 5), app.debugDescription)
        let beforePickerRefresh = try await proof()["botListReads"] as? Int ?? 0
        let pickerRefresh = try XCTUnwrap(URL(string: url + "/test/refresh-bot"))
        let (_, pickerResponse) = try await URLSession.shared.data(from: pickerRefresh)
        XCTAssertEqual((pickerResponse as? HTTPURLResponse)?.statusCode, 200)
        var afterPickerRefresh = beforePickerRefresh
        for _ in 0..<30 {
            afterPickerRefresh = try await proof()["botListReads"] as? Int ?? 0
            if afterPickerRefresh > beforePickerRefresh { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertGreaterThan(afterPickerRefresh, beforePickerRefresh)
        try await Task.sleep(for: .seconds(5))
        XCTAssertTrue(firstPhoto.exists, "Bot更新中も写真選択画面を残す")
        firstPhoto.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        let slider = app.sliders["アバター画像の拡大・縮小"]
        XCTAssertTrue(slider.waitForExistence(timeout: 5), app.debugDescription)
        slider.adjust(toNormalizedSliderPosition: 0.75)
        let selectedZoom = slider.value as? String

        let before = try await proof()["botListReads"] as? Int ?? 0
        let refresh = try XCTUnwrap(URL(string: url + "/test/refresh-bot"))
        let (_, response) = try await URLSession.shared.data(from: refresh)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        var after = before
        for _ in 0..<30 {
            after = try await proof()["botListReads"] as? Int ?? 0
            if after > before { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertGreaterThan(after, before)
        try await Task.sleep(for: .seconds(5))
        XCTAssertTrue(slider.exists, "Bot更新後も選択した画像の調整画面を残す")
        XCTAssertEqual(slider.value as? String, selectedZoom, "Bot更新後も未保存の調整を残す")
        app.buttons["キャンセル"].tap()
    }

    func testPhoneImageChangePreparationSurvivesBotRefreshAndForegroundReturn() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの画像変更準備を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let delay = try XCTUnwrap(URL(string: url + "/test/delay-profile?ms=4500"))
        let (_, delayed) = try await URLSession.shared.data(from: delay)
        XCTAssertEqual((delayed as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url, "-bellbot-preview-events"]
        app.launch()
        defer { app.terminate() }
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap(); app.buttons["詳細"].tap()
        app.buttons["profile-small-avatar"].tap()
        app.buttons["profile-image-change"].tap()
        XCTAssertTrue(app.staticTexts["画像情報を確認しています…"].waitForExistence(timeout: 3))
        let refresh = try XCTUnwrap(URL(string: url + "/test/refresh-bot"))
        let (_, response) = try await URLSession.shared.data(from: refresh)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
#if !targetEnvironment(macCatalyst)
        XCUIDevice.shared.press(.home)
#endif
        app.activate()
        let firstPhoto = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
        XCTAssertTrue(firstPhoto.waitForExistence(timeout: 8), "準備中の復帰後も写真一覧を開く")
        firstPhoto.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(app.sliders["アバター画像の拡大・縮小"].waitForExistence(timeout: 5),
                      "選択した画像の調整へ進む")
    }

    func testPhoneOwnerPhotoSurvivesInitialRulesReply() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneのオーナー写真を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let delay = try XCTUnwrap(URL(string: url + "/test/delay-user-rules?ms=20000"))
        let (_, delayed) = try await URLSession.shared.data(from: delay)
        XCTAssertEqual((delayed as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        app.tabBars.buttons["設定"].tap()
        app.buttons["settings-profile"].tap()
        let change = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "写真を変更")).firstMatch
        XCTAssertTrue(change.waitForExistence(timeout: 5))
        XCTAssertEqual(change.images.count, 0)
        change.tap()
        let firstPhoto = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
        XCTAssertTrue(firstPhoto.waitForExistence(timeout: 5), app.debugDescription)
        firstPhoto.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(app.buttons["使用する"].waitForExistence(timeout: 5))
        app.buttons["使用する"].tap()
        XCTAssertEqual(change.images.count, 1, "未保存の写真を編集画面へ反映する")
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (pendingData, _) = try await URLSession.shared.data(from: proofURL)
        let pendingProof = try XCTUnwrap(JSONSerialization.jsonObject(with: pendingData) as? [String: Any])
        XCTAssertEqual(pendingProof["userRulesCompletions"] as? Int ?? 0, 0,
                       "写真選択を初回応答より先に完了させる")
        var completions = 0
        for _ in 0..<120 {
            let (data, _) = try await URLSession.shared.data(from: proofURL)
            let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            completions = proof["userRulesCompletions"] as? Int ?? 0
            if completions > 0 { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertGreaterThan(completions, 0)
        XCTAssertEqual(change.images.count, 1, "初回のユーザー規範取得後も未保存の写真を保持する")
    }

    func testPhoneNewMemberPhotoSurvivesInitialModelsReply() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの新規メンバー写真を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let delay = try XCTUnwrap(URL(string: url + "/test/delay-models?ms=20000"))
        let (_, delayed) = try await URLSession.shared.data(from: delay)
        XCTAssertEqual((delayed as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        app.buttons["メンバーまたはルームを追加"].tap()
        app.buttons["メンバーを追加"].tap()
        let change = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "小画像を変更")).firstMatch
        XCTAssertTrue(change.waitForExistence(timeout: 5))
        XCTAssertTrue(change.isEnabled)
        XCTAssertEqual(change.images.count, 0)
        change.tap()
        let firstPhoto = app.images.matching(identifier: "PXGGridLayout-Info").firstMatch
        XCTAssertTrue(firstPhoto.waitForExistence(timeout: 5), app.debugDescription)
        firstPhoto.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(app.buttons["使用する"].waitForExistence(timeout: 5))
        app.buttons["使用する"].tap()
        XCTAssertEqual(change.images.count, 1, "未保存の写真をメンバー編集画面へ反映する")
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (pendingData, _) = try await URLSession.shared.data(from: proofURL)
        let pendingProof = try XCTUnwrap(JSONSerialization.jsonObject(with: pendingData) as? [String: Any])
        XCTAssertEqual(pendingProof["modelsCompletions"] as? Int ?? 0, 0,
                       "写真選択を初回応答より先に完了させる")
        var completions = 0
        for _ in 0..<120 {
            let (data, _) = try await URLSession.shared.data(from: proofURL)
            let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            completions = proof["modelsCompletions"] as? Int ?? 0
            if completions > 0 { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertGreaterThan(completions, 0)
        XCTAssertEqual(change.images.count, 1, "初回のモデル候補取得後も未保存の写真を保持する")
    }

    func testPhoneSmallCropSavesWithoutReplacingLargeImage() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの小画像編集を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap(); app.buttons["詳細"].tap()
        app.buttons["profile-small-avatar"].tap()
        XCTAssertTrue(app.staticTexts["小画像"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["profile-image-change"].exists)
        app.buttons["profile-image-adjust"].tap()
        let slider = app.sliders["アバター画像の拡大・縮小"]
        XCTAssertTrue(slider.waitForExistence(timeout: 5))
        slider.adjust(toNormalizedSliderPosition: 0.5)
        app.buttons["使用する"].tap()
        XCTAssertTrue(app.staticTexts["画像を保存しました。"].waitForExistence(timeout: 10))

        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let writes = try XCTUnwrap(proof["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, 1)
        XCTAssertEqual(writes[0]["keys"] as? [String], ["avatar", "avatarCrop", "avatarSource"])
        XCTAssertEqual(writes[0]["small"] as? Bool, true)
        XCTAssertEqual(writes[0]["large"] as? Bool, false)
        let crop = try XCTUnwrap(writes[0]["smallCrop"] as? [String: Any])
        XCTAssertLessThan(crop["width"] as? Double ?? 1, 1)
        let detailURL = try XCTUnwrap(URL(string: url + "/api/bots/bot-one"))
        let (detailData, _) = try await URLSession.shared.data(from: detailURL)
        let detail = try XCTUnwrap(JSONSerialization.jsonObject(with: detailData) as? [String: Any])
        let saved = try XCTUnwrap(detail["bot"] as? [String: Any])
        XCTAssertTrue((saved["avatarSource"] as? String ?? "").hasPrefix("data:image/"))
        XCTAssertEqual((saved["avatarLargeCrop"] as? [String: Any])?["width"] as? Double, 1,
                       "小画像の再調整は独立した大画像を保持する")
    }

    func testPhoneLargeCropSavesSquareSelectionAndKeepsSmallImage() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの大画像編集を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap(); app.buttons["詳細"].tap()
        app.buttons["profile-large-avatar"].tap()
        XCTAssertTrue(app.staticTexts["大画像"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["profile-image-change"].exists)
        app.buttons["profile-image-adjust"].tap()
        let slider = app.sliders["アバター画像の拡大・縮小"]
        XCTAssertTrue(slider.waitForExistence(timeout: 5))
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = "iPhoneの正方形大画像編集"
        capture.lifetime = .keepAlways
        add(capture)
        slider.adjust(toNormalizedSliderPosition: 0.5)
        app.buttons["使用する"].tap()
        XCTAssertTrue(app.staticTexts["画像を保存しました。"].waitForExistence(timeout: 10))

        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let writes = try XCTUnwrap(proof["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, 1)
        XCTAssertEqual(writes[0]["keys"] as? [String], ["avatarLarge", "avatarLargeCrop", "avatarLargeSource"])
        XCTAssertEqual(writes[0]["large"] as? Bool, true)
        XCTAssertEqual(writes[0]["small"] as? Bool, false)
        let crop = try XCTUnwrap(writes[0]["largeCrop"] as? [String: Any])
        XCTAssertEqual(crop["width"] as? Double ?? 0, crop["height"] as? Double ?? 0, accuracy: 0.001)
    }

    func testPhoneImageTargetsStaySeparateAndCancelDoesNotSave() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhoneの画像入口を確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        let bot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "ユキ")).firstMatch
        XCTAssertTrue(bot.waitForExistence(timeout: 10))
        bot.tap(); app.buttons["詳細"].tap()
        app.buttons["profile-small-avatar"].tap()
        XCTAssertTrue(app.staticTexts["小画像"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["profile-image-change"].exists)
        app.buttons["profile-image-adjust"].tap()
        XCTAssertTrue(app.sliders["アバター画像の拡大・縮小"].waitForExistence(timeout: 5))
        app.buttons["キャンセル"].tap()
        app.buttons["profile-large-avatar"].tap()
        XCTAssertTrue(app.staticTexts["大画像"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["profile-image-change"].exists)
        XCTAssertTrue(app.buttons["profile-image-adjust"].exists)
        app.buttons["profile-image-close"].tap()
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual((proof["writes"] as? [[String: Any]])?.count, 0)
    }

    func testTabletKeepsInspectorWithNewProfileContent() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPadの詳細パネルを確認する試験です。")
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_PROFILE_TERMINAL_URL"])
        try await reset(url)
        XCUIDevice.shared.orientation = .landscapeLeft
        defer { XCUIDevice.shared.orientation = .portrait }
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-profile-terminal",
                               "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }

        let search = app.textFields["メンバー・ルームを検索"]
        XCTAssertTrue(search.waitForExistence(timeout: 10))
        search.tap(); search.typeText("zzz")
        XCTAssertTrue(app.buttons["検索を消去"].waitForExistence(timeout: 5))
        app.buttons["検索を消去"].tap()
        XCTAssertFalse(app.buttons["検索を消去"].exists)
        app.terminate()
        app.launch()

        let bot = app.buttons["conversation-bot-one"]
        XCTAssertTrue(bot.waitForExistence(timeout: 5))
        bot.tap()
        let inspector = app.buttons["メンバーを編集"]
        XCTAssertTrue(inspector.waitForExistence(timeout: 5))
        let aiHeading = app.staticTexts["AIと操作"]
        if !aiHeading.isHittable { app.buttons["詳細パネル"].tap() }
        let profileImage = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        profileImage.name = "iPadの詳細パネル"
        profileImage.lifetime = .keepAlways
        add(profileImage)
        XCTAssertTrue(aiHeading.isHittable, "iPadの詳細パネルを実際に表示する。AI=\(aiHeading.frame)、編集=\(inspector.frame)")
        XCTAssertEqual(app.sheets.count, 0)
        XCTAssertTrue(app.staticTexts["AIと操作"].waitForExistence(timeout: 5))
        let effort = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "で動きます")).firstMatch
        XCTAssertTrue(effort.exists)
        XCTAssertTrue(app.staticTexts["担当する仕事"].exists)
        XCTAssertTrue(app.buttons["会話セッションを再起動"].exists)
    }

    private func reset(_ url: String) async throws {
        let target = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: target)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
    }

    private func shot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "iphone-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private func screenReadCount(_ url: String) async throws -> Int {
        let reads = try await screenReads(url)
        return reads.count
    }

    private func screenReads(_ url: String) async throws -> [[String: Any]] {
        let target = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: target)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let reads = try XCTUnwrap(proof["reads"] as? [[String: Any]])
        return reads.filter { ($0["path"] as? String)?.hasSuffix("/screen") == true }
    }
}
