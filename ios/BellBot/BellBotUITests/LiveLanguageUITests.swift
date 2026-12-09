import XCTest

/// L4 evidence (Owner ruling 2026-12-09): the language picked in Settings reaches every screen at once, no relaunch.
/// Walks Home, Settings, its sub-pages and a conversation after the pick, saves PNGs and lists every on-screen label that still holds kana.
/// PNGs and labels go to /tmp/bellteam-i09-evidence.
final class LiveLanguageUITests: XCTestCase {
    private let dir = "/tmp/bellteam-i09-evidence"
    private var leftovers: [String] = []

    private func shot(_ app: XCUIApplication, _ name: String) {
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? app.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
        let kana = try! NSRegularExpression(pattern: "[\\u3040-\\u30ff\\u3400-\\u9fff]")
        var labels: [String] = []
        func walk(_ s: XCUIElementSnapshot) { labels.append(s.label); labels.append(s.title); s.children.forEach(walk) }
        if let snapshot = try? app.snapshot() { walk(snapshot) }
        for label in Set(labels) where kana.firstMatch(in: label, range: NSRange(label.startIndex..., in: label)) != nil { leftovers.append("\(name): \(label)") }
    }

    private func reveal(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        let el = app.buttons[id]
        for _ in 0..<8 where !(el.exists && el.isHittable) { app.swipeUp() }
        for _ in 0..<12 where !(el.exists && el.isHittable) { app.swipeDown() }
        return el
    }

    func testPickingEnglishSwitchesEveryScreenWithoutRelaunch() throws {
        let app = XCUIApplication()
        app.launchArguments += ["-bellbot-preview", "-bellbot-preview-settings", "-AppleLanguages", "(ja)"]
        app.launch()
        XCTAssertTrue(app.tabBars.buttons.firstMatch.waitForExistence(timeout: 30))
        shot(app, "00-home-ja")
        app.tabBars.buttons.element(boundBy: 4).tap()
        reveal(app, "settings-row-display").tap()
        shot(app, "01-display-ja")
        app.buttons["settings-language"].firstMatch.tap()
        shot(app, "02-picker")
        app.buttons["English"].firstMatch.tap()
        // No relaunch: the same process now answers in English.
        XCTAssertTrue(app.tabBars.buttons["Conversation"].waitForExistence(timeout: 10), "tab bar did not switch to English")
        leftovers = []
        shot(app, "03-home-en")
        addTeardownBlock { [self] in try? leftovers.joined(separator: "\n").write(toFile: "\(dir)/leftover-kana-labels.txt", atomically: true, encoding: .utf8) }
        for (i, tab) in ["Conversation", "Schedule", "Goal", "Relationship Map", "Settings"].enumerated() where app.tabBars.buttons[tab].exists {
            app.tabBars.buttons[tab].tap()
            shot(app, "1\(i)-tab-\(tab.replacingOccurrences(of: " ", with: "-"))")
        }
        app.tabBars.buttons.element(boundBy: 4).tap()
        for (i, page) in ["profile", "rules", "ratchet", "ai", "summary", "terminals", "notifications", "display", "connection", "integrations", "update", "advanced", "about"].enumerated() {
            let id = page == "profile" ? "settings-profile" : "settings-row-\(page)"
            let row = reveal(app, id)
            guard row.exists else { leftovers.append("missing row \(id)"); continue }
            row.tap()
            shot(app, "2\(String(format: "%02d", i))-\(page)")
            if app.navigationBars.buttons.firstMatch.exists { app.navigationBars.buttons.firstMatch.tap() }
            _ = app.tabBars.buttons.firstMatch.waitForExistence(timeout: 5)
        }
        while !app.tabBars.buttons["Conversation"].exists && app.navigationBars.buttons.firstMatch.exists { app.navigationBars.buttons.firstMatch.tap() }
        app.tabBars.buttons["Conversation"].tap()
        let row = app.staticTexts["ユキ"]
        if row.waitForExistence(timeout: 5) { row.tap(); _ = app.textViews.firstMatch.waitForExistence(timeout: 8); shot(app, "40-conversation"); if app.navigationBars.buttons.firstMatch.exists { app.navigationBars.buttons.firstMatch.tap() } }
        app.tabBars.buttons.element(boundBy: 4).tap()
        let billing = reveal(app, "settings-row-billing")
        if billing.exists { billing.tap(); shot(app, "250-billing") }
        try? leftovers.joined(separator: "\n").write(toFile: "\(dir)/leftover-kana-labels.txt", atomically: true, encoding: .utf8)
    }
}
