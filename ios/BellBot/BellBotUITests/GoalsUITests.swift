import XCTest
import UIKit

@MainActor
final class GoalsUITests: XCTestCase {
    func testTabletGoalListShowsAvailabilityAndStatus() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPadの一覧画面を確認する試験です。")
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        let goals = app.buttons["ゴール"]
        XCTAssertTrue(goals.waitForExistence(timeout: 5))
        goals.tap()
        XCTAssertTrue(app.staticTexts["利用者に今日の進捗を届ける"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["ゴールなし"].exists, "専用一覧は設定済みだけ表示する")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "このメンバーではゴール機能をまだ利用できません。")).firstMatch.exists)
        let image = XCTAttachment(screenshot: app.screenshot())
        image.name = "iPadのゴール一覧"
        image.lifetime = .keepAlways
        add(image)
    }

    func testTabletGoalEditorSavesOneFieldAtATime() async throws {
        try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPadの編集画面を確認する試験です。")
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        app.buttons["ゴール"].tap()
        let create = app.buttons["goal-create-bot-one"]
        XCTAssertTrue(create.waitForExistence(timeout: 10))
        create.tap()
        let objective = app.textViews["goal-objective-input"]
        XCTAssertTrue(objective.waitForExistence(timeout: 5))
        objective.tap(); objective.typeText("iPadで確認する目的")
        let editorImage = XCTAttachment(screenshot: app.screenshot())
        editorImage.name = "iPadのゴール編集"
        editorImage.lifetime = .keepAlways
        add(editorImage)
        let hideKeyboard = app.keyboards.buttons["キーボードを非表示"]
        if hideKeyboard.exists { hideKeyboard.tap() }
        XCTAssertTrue(app.buttons["保存"].isEnabled, "iPadの編集内容を保存できる状態にする")
        app.buttons["保存"].tap()
        XCTAssertTrue(app.buttons["goal-edit-bot-one"].waitForExistence(timeout: 5))

        app.buttons["goal-edit-bot-one"].tap()
        app.buttons["トークン予算"].tap()
        let budget = app.textFields["goal-budget-input"]
        XCTAssertTrue(budget.waitForExistence(timeout: 5))
        budget.tap(); budget.typeText("2500")
        app.buttons["保存"].tap()
        let amount = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "2,500")).firstMatch
        XCTAssertTrue(amount.waitForExistence(timeout: 5))
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (proofData, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: proofData) as? [String: Any])
        let writes = try XCTUnwrap(proof["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, 2)
        XCTAssertEqual(writes[0]["objective"] as? Bool, true)
        XCTAssertEqual(writes[0]["tokenBudget"] as? Bool, false)
        XCTAssertEqual(writes[1]["objective"] as? Bool, false)
        XCTAssertEqual(writes[1]["tokenBudget"] as? Bool, true)
    }

    func testGoalListUsesCapabilitiesAndChangesCurrentGoal() async throws {
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }

        app.tabBars.buttons["ゴール"].tap()
        XCTAssertTrue(app.staticTexts["利用者に今日の進捗を届ける"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.staticTexts["ゴールなし"].exists, "未設定のメンバーをカードにしない")
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "このメンバーではゴール機能をまだ利用できません。")).firstMatch.exists)
        XCTAssertFalse(app.buttons["goal-create-bot-one"].exists, "未対応の設定操作を出さない")
        XCTAssertFalse(app.buttons["goal-edit-bot-two"].exists, "未対応の編集操作を出さない")

        let pause = app.buttons["goal-pause-bot-two"]
        XCTAssertTrue(pause.exists)
        pause.tap()
        XCTAssertTrue(app.buttons["goal-resume-bot-two"].waitForExistence(timeout: 5))
        app.buttons["goal-resume-bot-two"].tap()
        XCTAssertTrue(app.buttons["goal-pause-bot-two"].waitForExistence(timeout: 5))
        app.buttons["goal-clear-bot-two"].tap()
        XCTAssertTrue(app.buttons["goal-clear-bot-two"].waitForNonExistence(timeout: 5))
    }

    func testGoalCreateAndEditWhenCapabilityIsAvailable() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }

        showGoalList(in: app)
        #if targetEnvironment(macCatalyst)
        // Macのツールバーは識別子と指定ラベルが外れ、「追加」で公開される。
        let create = app.toolbars.buttons["追加"]
        #else
        let create = app.buttons["goal-create-bot-one"]
        #endif
        XCTAssertTrue(create.waitForExistence(timeout: 10), app.debugDescription)
        clickOrTap(create)
        let objective = app.textViews["goal-objective-input"]
        XCTAssertTrue(objective.waitForExistence(timeout: 5), app.debugDescription)
        clickOrTap(objective); objective.typeText("明日の準備を整える")
        #if targetEnvironment(macCatalyst)
        let save = app.buttons["保存"]
        XCTAssertTrue(save.waitForExistence(timeout: 5), app.debugDescription)
        #endif
        clickOrTap(app.buttons["保存"])
        XCTAssertTrue(app.staticTexts["明日の準備を整える"].waitForExistence(timeout: 5), app.debugDescription)

        #if targetEnvironment(macCatalyst)
        let edit = app.scrollViews.buttons["goal-edit-bot-one"]
        XCTAssertTrue(edit.waitForExistence(timeout: 5), app.debugDescription)
        clickOrTap(edit)
        #else
        clickOrTap(app.buttons["goal-edit-bot-one"])
        #endif
        #if targetEnvironment(macCatalyst)
        XCTAssertTrue(app.buttons["トークン予算"].waitForExistence(timeout: 5), app.debugDescription)
        #endif
        clickOrTap(app.buttons["トークン予算"])
        let budget = app.textFields["goal-budget-input"]
        XCTAssertTrue(budget.waitForExistence(timeout: 5), app.debugDescription)
        clickOrTap(budget); budget.typeText("2000")
        #if targetEnvironment(macCatalyst)
        XCTAssertTrue(save.waitForExistence(timeout: 5), app.debugDescription)
        #endif
        clickOrTap(app.buttons["保存"])
        let amount = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "2,000")).firstMatch
        XCTAssertTrue(amount.waitForExistence(timeout: 5), app.debugDescription)
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (proofData, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: proofData) as? [String: Any])
        let writes = try XCTUnwrap(proof["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, 2)
        XCTAssertEqual(writes[0]["objective"] as? Bool, true)
        XCTAssertEqual(writes[0]["tokenBudget"] as? Bool, false)
        XCTAssertEqual(writes[1]["objective"] as? Bool, false)
        XCTAssertEqual(writes[1]["tokenBudget"] as? Bool, true)
    }

    func testEditorKeepsDraftWhenSameBindingCapabilitiesChange() async throws {
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        app.tabBars.buttons["ゴール"].tap()
        app.buttons["goal-create-bot-one"].tap()
        let objective = app.textViews["goal-objective-input"]
        XCTAssertTrue(objective.waitForExistence(timeout: 5))
        objective.tap(); objective.typeText("明日の準備")
        app.buttons["保存"].tap()
        XCTAssertTrue(app.buttons["goal-edit-bot-one"].waitForExistence(timeout: 5))

        app.buttons["goal-edit-bot-one"].tap()
        XCTAssertTrue(objective.waitForExistence(timeout: 5))
        objective.tap(); objective.typeText("追記")
        let draft = try XCTUnwrap(objective.value as? String)
        XCTAssertTrue(draft.contains("追記"))
        app.buttons["トークン予算"].tap()
        let budget = app.textFields["goal-budget-input"]
        XCTAssertTrue(budget.waitForExistence(timeout: 5))
        budget.tap(); budget.typeText("2000")
        XCTAssertFalse(objective.exists)

        let changed = try XCTUnwrap(URL(string: url + "/test/fields?bot=bot-one&mode=objective-only"))
        let (_, changeResponse) = try await URLSession.shared.data(from: changed)
        XCTAssertEqual((changeResponse as? HTTPURLResponse)?.statusCode, 200)
        #if targetEnvironment(macCatalyst)
        throw XCTSkip("前面復帰の操作はiPhone・iPadの試験です。")
        #else
#if !targetEnvironment(macCatalyst)
        XCUIDevice.shared.press(.home)
#endif
        #endif
        app.activate()
        XCTAssertTrue(objective.waitForExistence(timeout: 8))
        XCTAssertTrue(budget.waitForNonExistence(timeout: 5))
        XCTAssertEqual(objective.value as? String, draft, "編集中の目的文を保つ")
        app.buttons["保存"].tap()
        XCTAssertTrue(app.staticTexts[draft].waitForExistence(timeout: 5))
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (proofData, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: proofData) as? [String: Any])
        let writes = try XCTUnwrap(proof["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, 2)
        XCTAssertEqual(writes[1]["action"] as? String, "edit")
        XCTAssertEqual(writes[1]["objective"] as? Bool, true)
        XCTAssertEqual(writes[1]["tokenBudget"] as? Bool, false)
    }

    func testUnconfirmedGoalChangeWaitsForRefreshWithoutResending() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        showGoalList(in: app)
        #if targetEnvironment(macCatalyst)
        let pause = app.scrollViews.buttons["goal-pause-bot-two"]
        #else
        let pause = app.buttons["goal-pause-bot-two"]
        #endif
        XCTAssertTrue(pause.waitForExistence(timeout: 10), app.debugDescription)
        let next = try XCTUnwrap(URL(string: url + "/test/next?mode=unconfirmed"))
        let (_, nextResponse) = try await URLSession.shared.data(from: next)
        XCTAssertEqual((nextResponse as? HTTPURLResponse)?.statusCode, 200)
        clickOrTap(pause)
        let error = app.staticTexts["goal-error"]
        XCTAssertTrue(error.waitForExistence(timeout: 5), app.debugDescription)
        // 結果を確かめるまでは、古いカードと操作を現在の値として出さない。
        XCTAssertTrue(app.staticTexts["現在のゴールを確認できません"].exists, app.debugDescription)
        XCTAssertFalse(pause.exists, "結果不明の後に古い一時停止ボタンを出さない")
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (firstData, _) = try await URLSession.shared.data(from: proofURL)
        let first = try XCTUnwrap(JSONSerialization.jsonObject(with: firstData) as? [String: Any])
        XCTAssertEqual((first["writes"] as? [[String: Any]])?.count, 1)

        refreshGoalList(in: app)
        XCTAssertTrue(error.waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(pause.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(pause.isEnabled)
        let (lastData, _) = try await URLSession.shared.data(from: proofURL)
        let last = try XCTUnwrap(JSONSerialization.jsonObject(with: lastData) as? [String: Any])
        XCTAssertEqual((last["writes"] as? [[String: Any]])?.count, 1, "結果不明の変更POSTを再送しない")
    }

    func testLostGoalResponseReadsCurrentStateWithoutResending() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        showGoalList(in: app)
        let pause = app.buttons["goal-pause-bot-two"]
        XCTAssertTrue(pause.waitForExistence(timeout: 10))
        let next = try XCTUnwrap(URL(string: url + "/test/next?mode=drop-response"))
        let (_, nextResponse) = try await URLSession.shared.data(from: next)
        XCTAssertEqual((nextResponse as? HTTPURLResponse)?.statusCode, 200)
        clickOrTap(pause)
        XCTAssertTrue(app.staticTexts["goal-error"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.buttons["goal-resume-bot-two"].waitForExistence(timeout: 5),
                      "応答断後に現在の一時停止状態を読んで表示する")
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (proofData, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: proofData) as? [String: Any])
        XCTAssertEqual((proof["writes"] as? [[String: Any]])?.count, 1, "変更POSTを自動再送しない")
        XCTAssertEqual(proof["reads"] as? [String], ["bot-two"], "同じBotの現在状態を一度だけ読む")
    }

    func testOldGoalListCannotOverwriteAnEdit() async throws {
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        app.tabBars.buttons["ゴール"].tap()
        let edit = app.buttons["goal-edit-bot-two"]
        XCTAssertTrue(edit.waitForExistence(timeout: 10))
        edit.tap()
        let objective = app.textViews["goal-objective-input"]
        XCTAssertTrue(objective.waitForExistence(timeout: 5))
        objective.tap(); objective.typeText("追記")
        let changed = try XCTUnwrap(objective.value as? String)
        let save = app.buttons["保存"]
        XCTAssertTrue(save.isEnabled)

        let hold = try XCTUnwrap(URL(string: url + "/test/hold-list"))
        let (_, holdResponse) = try await URLSession.shared.data(from: hold)
        XCTAssertEqual((holdResponse as? HTTPURLResponse)?.statusCode, 200)
        #if targetEnvironment(macCatalyst)
        throw XCTSkip("前面復帰の操作はiPhone・iPadの試験です。")
        #else
#if !targetEnvironment(macCatalyst)
        XCUIDevice.shared.press(.home)
#endif
        #endif
        app.activate()
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        var held = 0
        for _ in 0..<50 {
            let (data, _) = try await URLSession.shared.data(from: proofURL)
            held = (try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any]))["heldLists"] as? Int ?? 0
            if held == 1 { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertEqual(held, 1)
        XCTAssertFalse(save.isEnabled, "旧一覧GET中は変更POSTを開始しない")
        let (beforeData, _) = try await URLSession.shared.data(from: proofURL)
        let before = try XCTUnwrap(JSONSerialization.jsonObject(with: beforeData) as? [String: Any])
        XCTAssertEqual((before["writes"] as? [[String: Any]])?.count, 0)

        let release = try XCTUnwrap(URL(string: url + "/test/release-list"))
        let (_, releaseResponse) = try await URLSession.shared.data(from: release)
        XCTAssertEqual((releaseResponse as? HTTPURLResponse)?.statusCode, 200)
        let enabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == true"), object: save)
        XCTAssertEqual(XCTWaiter.wait(for: [enabled], timeout: 5), .completed)
        XCTAssertEqual(objective.value as? String, changed, "一覧GET後も下書きを保持する")
        save.tap()
        XCTAssertTrue(app.staticTexts[changed].waitForExistence(timeout: 5))
        let (afterData, _) = try await URLSession.shared.data(from: proofURL)
        let after = try XCTUnwrap(JSONSerialization.jsonObject(with: afterData) as? [String: Any])
        let writes = try XCTUnwrap(after["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, 1)
        XCTAssertEqual(writes[0]["objective"] as? Bool, true)
        XCTAssertEqual(writes[0]["tokenBudget"] as? Bool, false)
    }

    func testTaggedClaudeGoalAndClearedHistory() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        showGoalList(in: app)
        XCTAssertTrue(app.staticTexts["資料を整理して報告する"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "使用トークン 1,234")).firstMatch.exists, app.debugDescription)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "CLI表示ターン数 2")).firstMatch.exists, app.debugDescription)
        XCTAssertTrue(app.staticTexts["利用者に今日の進捗を届ける"].exists, "v2 Codexのnative目的も表示する\n\(app.debugDescription)")
        XCTAssertFalse(app.buttons["goal-pause-bot-one"].exists, "Claudeに未対応の一時停止を出さない")
        XCTAssertFalse(app.buttons["goal-edit-bot-one"].exists)

        #if targetEnvironment(macCatalyst)
        let clear = app.scrollViews.buttons["goal-clear-bot-one"]
        XCTAssertTrue(clear.waitForExistence(timeout: 5), app.debugDescription)
        clickOrTap(clear)
        #else
        clickOrTap(app.buttons["goal-clear-bot-one"])
        #endif
        // 一覧は実際にゴールがあるメンバーだけを並べるので、取り消したカードは外れる。
        XCTAssertTrue(app.staticTexts["資料を整理して報告する"].waitForNonExistence(timeout: 5), app.debugDescription)
        #if targetEnvironment(macCatalyst)
        XCTAssertTrue(clear.waitForNonExistence(timeout: 5), app.debugDescription)
        #else
        XCTAssertTrue(app.buttons["goal-clear-bot-one"].waitForNonExistence(timeout: 5))
        #endif
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (proofData, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: proofData) as? [String: Any])
        let writes = try XCTUnwrap(proof["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, 1)
        XCTAssertEqual(writes[0]["action"] as? String, "clear")
        XCTAssertEqual(writes[0]["botId"] as? String, "bot-one")
    }

    func testGrokUsesCurrentStatusAndKeepsBusyUnavailable() async throws {
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        app.tabBars.buttons["ゴール"].tap()
        XCTAssertTrue(app.staticTexts["Grokの資料をまとめる"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["一時停止 · 待機"].exists)
        XCTAssertTrue(app.staticTexts["使用トークン 4,906 · 経過 14s"].exists)
        XCTAssertFalse(app.staticTexts["進行中 · 実行中"].exists, "保存されたnative.phaseを現在状態へ使わない")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "19,000")).firstMatch.exists,
                       "累積high-waterを現在のトークン量へ使わない")
        for action in ["create", "edit", "pause", "resume", "clear"] {
            XCTAssertFalse(app.buttons["goal-\(action)-bot-one"].exists)
        }
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "編集・再開・取り消しを操作できません。")).firstMatch.exists)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "現在ゴールを取得できません。")).firstMatch.exists)
        XCTAssertFalse(app.staticTexts["ゴールなし"].exists, "busyを空のゴールに見せない")
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual((proof["writes"] as? [[String: Any]])?.count, 0)
    }

    func testGrokSignedCurrentTokensRemainVisible() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        showGoalList(in: app)
        XCTAssertTrue(app.staticTexts["Grokの資料をまとめる"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["一時停止 · 待機"].exists)
        XCTAssertTrue(app.staticTexts["使用トークン -1 · 経過 14s"].exists,
                      "符号付きの現在値を0へ補正しない")
        XCTAssertFalse(app.staticTexts["ゴールを読み込めませんでした"].exists)
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual((proof["writes"] as? [[String: Any]])?.count, 0)
    }

    func testGrokDetailDisplaysRawFieldsAndAllowsNullPhase() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        showGoalList(in: app)
        XCTAssertTrue(app.staticTexts["Grokの資料をまとめる"].waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Active ⸬ · Planning"].exists, app.debugDescription)
        XCTAssertTrue(app.staticTexts["Planning · 4.9k / 1 tokens (100%) · 26s"].exists, app.debugDescription)
        XCTAssertFalse(app.staticTexts["進行中 · 待機"].exists, "保存native.phaseでdetailのnullを補わない")
        XCTAssertFalse(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "19,000")).firstMatch.exists)

        let change = try XCTUnwrap(URL(string: url + "/test/grok-null-phase"))
        let (_, changed) = try await URLSession.shared.data(from: change)
        XCTAssertEqual((changed as? HTTPURLResponse)?.statusCode, 200)
        refreshGoalList(in: app)
        XCTAssertTrue(app.staticTexts["4.9k / 1 tokens (100%) · 26s"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(app.staticTexts["Active ⸬ · Planning"].exists, app.debugDescription)
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual((proof["writes"] as? [[String: Any]])?.count, 0)
    }

    func testGrokIdleClearIsOneWriteAndReadsBackNoGoal() async throws {
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        app.tabBars.buttons["ゴール"].tap()
        let clear = app.buttons["goal-clear-bot-one"]
        XCTAssertTrue(clear.waitForExistence(timeout: 10))
        clear.tap()
        XCTAssertTrue(clear.waitForNonExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Grokの資料をまとめる"].exists)
        XCTAssertTrue(app.staticTexts["利用者に今日の進捗を届ける"].exists)

        let detailURL = try XCTUnwrap(URL(string: url + "/api/bots/bot-one/goal"))
        let (detailData, _) = try await URLSession.shared.data(from: detailURL)
        let detail = try XCTUnwrap(JSONSerialization.jsonObject(with: detailData) as? [String: Any])
        let snapshot = try XCTUnwrap(detail["snapshot"] as? [String: Any])
        XCTAssertTrue(snapshot["goal"] is NSNull, "fresh読戻しでもgoal:null")
        XCTAssertEqual((snapshot["capabilities"] as? [String: Any])?["clear"] as? Bool, false)

        app.buttons["ゴールを更新"].tap()
        XCTAssertFalse(clear.waitForExistence(timeout: 2))
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (proofData, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: proofData) as? [String: Any])
        let writes = try XCTUnwrap(proof["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, 1)
        XCTAssertEqual(writes[0]["action"] as? String, "clear")
        XCTAssertEqual(writes[0]["botId"] as? String, "bot-one")
    }

    func testGrokActiveAndDetailDoNotOfferClear() async throws {
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        app.tabBars.buttons["ゴール"].tap()
        XCTAssertTrue(app.staticTexts["進行中 · 待機"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["goal-clear-bot-one"].exists)

        let detailURL = try XCTUnwrap(URL(string: url + "/test/grok-detail-no-clear"))
        let (_, changed) = try await URLSession.shared.data(from: detailURL)
        XCTAssertEqual((changed as? HTTPURLResponse)?.statusCode, 200)
        app.buttons["ゴールを更新"].tap()
        XCTAssertTrue(app.staticTexts["Active ⸬ · Planning"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["goal-clear-bot-one"].exists)
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual((proof["writes"] as? [[String: Any]])?.count, 0)
    }

    func testChatPillShowsCurrentStateAndSharesGoalActions() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url, "-bellbot-preview-chat"]
        app.launch()
        defer { app.terminate() }
        let pill = app.buttons["chat-goal-pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        let active = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "進行中"), object: pill)
        XCTAssertEqual(XCTWaiter.wait(for: [active], timeout: 10), .completed)
        XCTAssertTrue(pill.label.contains("128秒"), "取得した経過時間だけを表示する")
        XCTAssertFalse(app.staticTexts["会話で確認する目的の全文"].exists, "閉じたピルには目的を出さない")
        clickOrTap(pill)
        XCTAssertTrue(app.staticTexts["会話で確認する目的の全文"].waitForExistence(timeout: 5))
        let capture = XCTAttachment(screenshot: app.screenshot())
        capture.name = "個別会話のゴールカード"
        capture.lifetime = .keepAlways
        add(capture)
        XCTAssertTrue(app.buttons["goal-edit-bot-one"].exists)
        clickOrTap(app.buttons["goal-pause-bot-one"])
        XCTAssertTrue(app.buttons["goal-resume-bot-one"].waitForExistence(timeout: 5))
        clickOrTap(app.buttons["goal-resume-bot-one"])
        XCTAssertTrue(app.buttons["goal-pause-bot-one"].waitForExistence(timeout: 5))
        clickOrTap(app.buttons["goal-clear-bot-one"])
        XCTAssertTrue(app.buttons["goal-clear-bot-one"].waitForNonExistence(timeout: 5))
        XCTAssertTrue(pill.label.contains("ゴールは設定されていません"))
        // The unset goal is a small pill under the input; keyboard open for the layout capture.
        let input = app.textViews["message-input"]
        clickOrTap(pill) // collapse the card: the capture shows the small unset pill
        if input.exists { input.tap(); input.typeText("Hello") }
        Thread.sleep(forTimeInterval: 1.5) // let the keyboard animation finish
        let unset = XCTAttachment(screenshot: app.screenshot())
        unset.name = "unset-goal-keyboard-open"
        unset.lifetime = .keepAlways
        add(unset)
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let writes = try XCTUnwrap(proof["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.map { $0["action"] as? String }, ["pause", "resume", "clear"])
        XCTAssertTrue((proof["reads"] as? [String])?.contains("bot-one") == true)
    }

    /// Device-ready: fixture calls go through the app's relay (fixtureCall), as the real-device runner cannot reach the LAN.
    func testChatGoalUnavailableAndUnsupportedShowReasons() async throws {
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        _ = try await fixtureCall(server: url, path: "/test/reset")
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url, "-bellbot-preview-chat"] + fixtureLaunchArguments(server: url)
        app.launch()
        allowLocalNetworkAlertIfShown()
        defer { app.terminate() }
        let pill = app.buttons["chat-goal-pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        pill.tap()
        // A real read failure: the pill says so and the card says it once, with 状態を更新.
        _ = try await fixtureCall(server: url, path: "/test/availability?bot=bot-one&mode=unavailable")
        app.buttons["状態を更新"].tap()
        let shown = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "ゴールの状態を確認できません"), object: pill)
        XCTAssertEqual(XCTWaiter.wait(for: [shown], timeout: 5), .completed)
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "現在ゴールを取得できません。")).count, 1)
        XCTAssertFalse(app.staticTexts["ゴールなし"].exists)
        XCTAssertFalse(app.buttons["goal-clear-bot-one"].exists)
        shot(app, "goal-failure-once")
        // An idle seat (reason seat_idle) is not a failure: it has no running goal, so the pill says so in a whole sentence.
        _ = try await fixtureCall(server: url, path: "/test/availability?bot=bot-one&mode=idle")
        app.terminate()
        app.launch()
        let none = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "ゴールは設定されていません"), object: pill)
        XCTAssertEqual(XCTWaiter.wait(for: [none], timeout: 10), .completed, "休止中の席はゴールが無いと言い切る")
        XCTAssertFalse(app.staticTexts["現在ゴールを取得できません。"].exists)
        shot(app, "goal-idle-not-set")
        // A bot without the goal feature has no pill at all.
        _ = try await fixtureCall(server: url, path: "/test/availability?bot=bot-one&mode=unsupported")
        app.terminate()
        app.launch()
        XCTAssertTrue(app.textViews["message-input"].waitForExistence(timeout: 10), "会話の入力欄が出る")
        try await Task.sleep(for: .seconds(3))
        XCTAssertFalse(pill.exists, "unsupported")
        shot(app, "goal-unsupported-no-pill")
    }

    /// Device-ready. A change whose outcome is unknown says so; a later failed refresh must not replace that sentence.
    func testChatUnknownChangeOutcomeSurvivesAFailedRefresh() async throws {
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        _ = try await fixtureCall(server: url, path: "/test/reset")
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url, "-bellbot-preview-chat"] + fixtureLaunchArguments(server: url)
        app.launch()
        allowLocalNetworkAlertIfShown()
        defer { app.terminate() }
        // Arm the fixture before opening the card: a fixture call may relaunch the app to reach its relay.
        _ = try await fixtureCall(server: url, path: "/test/next?mode=unconfirmed")
        let pill = app.buttons["chat-goal-pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        // Open the card only after the goal is read (while 確認しています the card has no actions).
        let active = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "進行中"), object: pill)
        XCTAssertEqual(XCTWaiter.wait(for: [active], timeout: 10), .completed)
        pill.tap()
        let pause = app.buttons["goal-pause-bot-one"]
        XCTAssertTrue(pause.waitForExistence(timeout: 5))
        pause.tap()
        let unknown = NSPredicate(format: "label CONTAINS %@", "変更結果を確認できませんでした")
        XCTAssertTrue(app.staticTexts.matching(unknown).firstMatch.waitForExistence(timeout: 8), "結果不明の文を出す")
        shot(app, "goal-unknown-outcome")
        _ = try await fixtureCall(server: url, path: "/test/fail-next-goal-get?mode=detail")
        if !app.buttons["状態を更新"].exists { pill.tap() }  // reopen if the relay call relaunched the app
        app.buttons["状態を更新"].tap()
        try await Task.sleep(for: .seconds(3))
        XCTAssertTrue(app.staticTexts.matching(unknown).firstMatch.exists, "読み直しの失敗で結果不明の文を消さない")
        XCTAssertEqual(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "現在のゴールを確認できません")).count, 0,
                       "一般の読取失敗の文に置き換えない")
        shot(app, "goal-unknown-outcome-after-failed-refresh")
        let proof = try await fixtureCall(server: url, path: "/test/proof")
        XCTAssertEqual((proof["writes"] as? [[String: Any]])?.count, 1, "結果不明の変更を再送しない")
    }

    private func shot(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = "iphone-uiall-\(name)"
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testChatLongGoalCanScrollWithoutHidingComposer() async throws {
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url, "-bellbot-preview-chat"]
        app.launch()
        defer { app.terminate() }
        let pill = app.buttons["chat-goal-pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        pill.tap()
        let objective = app.scrollViews["chat-goal-objective"]
        XCTAssertTrue(objective.waitForExistence(timeout: 5))
        XCTAssertGreaterThan(objective.frame.height, 100)
        XCTAssertLessThanOrEqual(objective.frame.height, 181)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "最後まで確認する。")).firstMatch.exists)
        XCTAssertTrue(app.textViews["message-input"].exists)
        XCTAssertTrue(app.buttons["goal-pause-bot-one"].exists)
    }

    func testChatGoalEditorSavesOneObjectiveChange() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, response) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url, "-bellbot-preview-chat"]
        app.launch()
        defer { app.terminate() }
        let pill = app.buttons["chat-goal-pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        clickOrTap(pill)
        let edit = app.buttons["goal-edit-bot-one"]
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        clickOrTap(edit)
        let objective = app.textViews["goal-objective-input"]
        XCTAssertTrue(objective.waitForExistence(timeout: 5))
        clickOrTap(objective); objective.typeText("追記")
        clickOrTap(app.buttons["保存"])
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "追記")).firstMatch.waitForExistence(timeout: 5))
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        let writes = try XCTUnwrap(proof["writes"] as? [[String: Any]])
        XCTAssertEqual(writes.count, 1)
        XCTAssertEqual(writes[0]["action"] as? String, "edit")
        XCTAssertEqual(writes[0]["objective"] as? Bool, true)
        XCTAssertEqual(writes[0]["tokenBudget"] as? Bool, false)
    }

    func testGoalPageHidesPreviousStatusAfterFailedRefresh() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, resetResponse) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((resetResponse as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url]
        app.launch()
        defer { app.terminate() }
        showGoalList(in: app)
        let objective = app.staticTexts["利用者に今日の進捗を届ける"]
        XCTAssertTrue(objective.waitForExistence(timeout: 10), app.debugDescription)

        let fail = try XCTUnwrap(URL(string: url + "/test/fail-next-goal-get?mode=list"))
        let (_, setFailure) = try await URLSession.shared.data(from: fail)
        XCTAssertEqual((setFailure as? HTTPURLResponse)?.statusCode, 200)
        refreshGoalList(in: app)
        XCTAssertTrue(app.staticTexts["現在のゴールを確認できません"].waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(objective.exists, "以前の成功値を現在のゴールとして表示しない")
        XCTAssertFalse(app.staticTexts["設定済みのゴールはありません"].exists)
        XCTAssertFalse(app.buttons["goal-pause-bot-two"].exists)

        refreshGoalList(in: app)
        XCTAssertTrue(objective.waitForExistence(timeout: 5), app.debugDescription)
        XCTAssertFalse(app.staticTexts["現在のゴールを確認できません"].exists)
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual((proof["writes"] as? [[String: Any]])?.count, 0)
    }

    func testChatPillHidesPreviousStatusAfterFailedRefresh() async throws {
        continueAfterFailure = false
        let url = try XCTUnwrap(ProcessInfo.processInfo.environment["BELLTEAM_GOALS_FIXTURE_URL"])
        let reset = try XCTUnwrap(URL(string: url + "/test/reset"))
        let (_, resetResponse) = try await URLSession.shared.data(from: reset)
        XCTAssertEqual((resetResponse as? HTTPURLResponse)?.statusCode, 200)
        let app = XCUIApplication()
        app.launchArguments = ["-bellbot-preview", "-bellbot-preview-server", url, "-bellbot-preview-chat"]
        app.launch()
        defer { app.terminate() }
        let pill = app.buttons["chat-goal-pill"]
        XCTAssertTrue(pill.waitForExistence(timeout: 10))
        let active = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "進行中"), object: pill)
        XCTAssertEqual(XCTWaiter.wait(for: [active], timeout: 10), .completed)
        XCTAssertTrue(pill.label.contains("128秒"))
        clickOrTap(pill)
        let objective = app.staticTexts["会話で確認する目的の全文"]
        XCTAssertTrue(objective.waitForExistence(timeout: 5))

        let fail = try XCTUnwrap(URL(string: url + "/test/fail-next-goal-get?mode=detail"))
        let (_, setFailure) = try await URLSession.shared.data(from: fail)
        XCTAssertEqual((setFailure as? HTTPURLResponse)?.statusCode, 200)
        clickOrTap(app.buttons["状態を更新"])
        let unavailable = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "ゴールの状態を確認できません"), object: pill)
        XCTAssertEqual(XCTWaiter.wait(for: [unavailable], timeout: 5), .completed)
        XCTAssertFalse(pill.label.contains("128秒"), "古い経過時間を現在値として表示しない")
        XCTAssertTrue(app.staticTexts["現在のゴールを確認できません。状態を更新してください。"].exists)
        XCTAssertFalse(objective.exists)
        XCTAssertFalse(app.buttons["goal-pause-bot-one"].exists)

        clickOrTap(app.buttons["状態を更新"])
        let restored = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label CONTAINS %@", "進行中"), object: pill)
        XCTAssertEqual(XCTWaiter.wait(for: [restored], timeout: 5), .completed)
        XCTAssertTrue(pill.label.contains("128秒"))
        XCTAssertTrue(objective.exists)
        let proofURL = try XCTUnwrap(URL(string: url + "/test/proof"))
        let (data, _) = try await URLSession.shared.data(from: proofURL)
        let proof = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual((proof["writes"] as? [[String: Any]])?.count, 0)
    }

    private func refreshGoalList(in app: XCUIApplication) {
        #if targetEnvironment(macCatalyst)
        let refresh = app.toolbars.buttons["更新"]
        XCTAssertTrue(refresh.waitForExistence(timeout: 5), app.debugDescription)
        clickOrTap(refresh)
        #else
        clickOrTap(app.buttons["ゴールを更新"])
        #endif
    }

    private func showGoalList(in app: XCUIApplication) {
        #if targetEnvironment(macCatalyst)
        let goals = app.buttons["ゴール"]
        #else
        let goals = app.tabBars.buttons["ゴール"]
        #endif
        XCTAssertTrue(goals.waitForExistence(timeout: 5), app.debugDescription)
        clickOrTap(goals)
    }

    private func clickOrTap(_ element: XCUIElement) {
        #if targetEnvironment(macCatalyst)
        element.click()
        #else
        element.tap()
        #endif
    }
}
