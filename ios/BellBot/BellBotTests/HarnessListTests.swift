import XCTest
@testable import BellBot

/// docs/architecture/app-harness-list.md: the server's AI list, its fallback to today's lists, and the OpenCode goal.
final class HarnessListTests: XCTestCase {
    private let list = try! JSONDecoder().decode(HarnessList.self, from: Data(#"""
    {"harnesses":[
      {"id":"codex","name":"Codex","uses":["member","fallbackHome","fallbackTarget","background"],"planMode":true},
      {"id":"newai","name":"New AI","uses":["member","background","later-use"],"planMode":false,"more":1},
      {"id":"broken","uses":["member"]},
      {"id":"claude","name":"Claude","uses":["fallbackTarget"]}]}
    """#.utf8))

    func testUnreadableRowIsSkippedAndAnUnreadableBodyIsNoList() {
        XCTAssertEqual(list.rows.map(\.id), ["codex", "newai", "claude"])
        XCTAssertNil(list.row("claude")?.planMode)
        XCTAssertNil(try? JSONDecoder().decode(HarnessList.self, from: Data(#"{"error":"NOT_FOUND"}"#.utf8)))
    }

    func testAnInventedIdAppearsInEachPickerByItsUsesAndASavedOneSurvives() {
        let today = ["codex", "claude"]
        XCTAssertEqual(HarnessList.options(list, use: .member, today: today, saved: "").map(\.id), ["codex", "newai"])
        XCTAssertEqual(HarnessList.options(list, use: .background, today: today, saved: "").map(\.name), ["Codex", "New AI"])
        // A saved AI that the picker does not offer stays, by name; only an id without a row is retired.
        XCTAssertEqual(HarnessList.options(list, use: .member, today: today, saved: "claude").last, .init(id: "claude", name: "Claude", retired: false))
        XCTAssertEqual(HarnessList.options(list, use: .member, today: today, saved: "gone").last, .init(id: "gone", name: "gone", retired: true))
    }

    func testWithoutAnAnswerTodaysListsApply() {
        let options = HarnessList.options(nil, use: .member, today: ["codex", "claude"], saved: "gone")
        XCTAssertEqual(options.map(\.id), ["codex", "claude", "gone"])
        XCTAssertEqual(options.map(\.retired), [false, false, true])
        XCTAssertEqual(HarnessList.preselected("codex", use: .member, in: nil), "codex")
        XCTAssertEqual(HarnessList.preselected("claude", use: .fallbackHome, in: list), "codex")
        XCTAssertEqual(HarnessList.preselected("claude", use: .fallbackTarget, in: list), "claude")
    }

    func testAFallbackStepWithAnUnknownIdIsReadAndSentBackUnchanged() throws {
        let json = #"{"harness":"newai","model":"m"}"#
        let step = try JSONDecoder().decode(RateLimitFallbackStep.self, from: Data(json.utf8))
        XCTAssertEqual(step.harness.rawValue, "newai")
        let sent = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(step)) as? [String: String])
        XCTAssertEqual(sent, ["harness": "newai", "model": "m"])
        XCTAssertEqual(RateLimitFallbackHarness.choices(home: false, catalog: [:], current: step.harness, list: list).map(\.rawValue),
                       ["codex", "claude", "newai"])
    }

    private func snapshot(_ bot: String, _ goal: String) -> String {
        #"{"botId":"\#(bot)","availability":"available","capabilities":{"inspect":true,"create":true,"edit":true,"pause":true,"resume":true,"clear":true},"fieldCapabilities":{"create":{"objective":true,"tokenBudget":false,"combined":false},"edit":{"objective":true,"tokenBudget":false,"combined":false}},"binding":null,"goal":\#(goal)}"#
    }

    private func openCodeGoal(_ status: String, _ reason: String) -> String {
        #"{"kind":"opencode-machine","native":{"id":"g","objective":"o","status":"\#(status)","reason":\#(reason),"rounds":2,"maxRounds":10,"updatedAt":1}}"#
    }

    func testOneUnknownGoalKindKeepsTheOtherMembers() throws {
        let json = "[\(snapshot("a", #"{"kind":"later-cli","native":{}}"#)),\(snapshot("b", openCodeGoal("active", "null")))]"
        let goals = try JSONDecoder().decode([GoalSnapshot].self, from: Data(json.utf8))
        XCTAssertEqual(goals.map(\.botId), ["a", "b"])
        XCTAssertEqual(goals[0].availability, .unavailable)
        XCTAssertFalse(goals[0].capabilities.create)
        XCTAssertEqual(goals[1].goal?.objective, "o")
        XCTAssertEqual(goals[1].goal?.isActive, true)
        XCTAssertNil(goals[1].goal?.tokenBudget)
        XCTAssertNil(goals[1].goal?.pauseReason)
    }

    func testAPausedOpenCodeGoalSaysWhy() throws {
        let reason = { (text: String) throws -> String? in
            try JSONDecoder().decode(NativeGoal.self, from: Data(self.openCodeGoal("paused", #""\#(text)""#).utf8)).pauseReason
        }
        for known in ["Stopped by the user", "The server restarted while the goal was active", "The goal stopped after an error"] {
            XCTAssertNotEqual(try reason(known), known)
            XCTAssertNotNil(try reason(known))
        }
        XCTAssertTrue(try reason("Not making progress: same error")?.hasSuffix("same error") == true)
        XCTAssertTrue(try reason("The session failed: quota")?.hasSuffix("quota") == true)
        XCTAssertEqual(try reason("Something else"), "Something else")
    }
}
