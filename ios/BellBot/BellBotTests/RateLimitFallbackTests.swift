import Foundation
import XCTest
@testable import BellBot

final class RateLimitFallbackTests: XCTestCase {
    func testPatchEncodesExplicitNullRevisionAndOmitsUnspecifiedEffort() throws {
        let pattern = pattern(effort: nil)
        let data = try JSONEncoder().encode(RateLimitFallbackUpdate(expectedRevision: nil, patterns: [pattern]))
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertTrue(payload["expectedRevision"] is NSNull)
        let patterns = try XCTUnwrap(payload["patterns"] as? [[String: Any]])
        let steps = try XCTUnwrap(patterns[0]["steps"] as? [[String: String]])
        XCTAssertEqual(steps, [["harness": "claude", "model": "sonnet"]])
    }

    func testHomeEffortOverlapMatchesServerSemantics() {
        XCTAssertNotNil(pattern(effort: nil).problem(overlapping: [pattern(effort: "high")]))
        XCTAssertNotNil(pattern(effort: "high").problem(overlapping: [pattern(effort: nil)]))
        XCTAssertNotNil(pattern(effort: "high").problem(overlapping: [pattern(effort: "high")]))
        XCTAssertNil(pattern(effort: "high").problem(overlapping: [pattern(effort: "medium")]))
        var target = pattern(effort: "medium")
        target.steps.append(pattern(effort: "high").steps[0])
        XCTAssertNil(pattern(effort: "high").problem(overlapping: [target]))
    }

    func testConflictKeepsDraftUntilOwnerChoosesWhichVersionToUse() {
        var draft = RateLimitFallbackDraft()
        draft.receive(.init(revision: "first", patterns: [pattern(effort: "medium")]))
        draft.patterns = []
        XCTAssertEqual(draft.update?.expectedRevision, "first")
        XCTAssertEqual(draft.update?.patterns, [])

        let savedElsewhere = RateLimitFallbackRecord(revision: "second", patterns: [pattern(effort: "high")])
        draft.requireReview()
        draft.receive(savedElsewhere)
        XCTAssertTrue(draft.needsReview)
        XCTAssertEqual(draft.latest, savedElsewhere)
        XCTAssertTrue(draft.patterns.isEmpty)
        XCTAssertNil(draft.update)

        draft.keepDraft()
        XCTAssertEqual(draft.update?.expectedRevision, "second")
        XCTAssertEqual(draft.update?.patterns, [])

        draft.requireReview()
        draft.receive(.init(revision: "third", patterns: []))
        XCTAssertFalse(draft.needsReview)
        XCTAssertEqual(draft.saved?.revision, "third")
        XCTAssertNil(draft.update)
    }

    func testHighlightsFirstUsableFallbackAfterLimitedHome() {
        let pattern = RateLimitFallbackPattern(steps: [
            .init(harness: .claude, model: "claude-sonnet-4-6"),
            .init(harness: .antigravity, model: "claude-opus-4-6"),
            .init(harness: .cursor, model: "cursor-smart"),
            .init(harness: .antigravity, model: "gemini-3-pro"),
        ])
        let legacyFirst = account(.claude, known: [.init(scope: "sonnet", resetAt: nil)])
        let thirdParty = account(.antigravity, limits: ["third_party"])
        let cursor = account(.cursor, limits: ["other_models:cursor-smart"])
        XCTAssertEqual(pattern.activeStep(in: [legacyFirst, thirdParty, cursor]), 3)
        XCTAssertEqual(pattern.activeStep(in: [legacyFirst, thirdParty, account(.cursor, limits: ["other_models:another"])]), 2)
        XCTAssertNil(pattern.activeStep(in: [legacyFirst, account(.antigravity, limits: ["all"]), cursor]))
        XCTAssertNil(pattern.activeStep(in: [account(.claude, known: [.init(scope: "opus", resetAt: nil)]), thirdParty, cursor]))
    }

    func testClaudeRequiresTheAuthoritativeProjectionAtEveryVisitedStep() throws {
        let base = #"{"harness":"claude","slots":[{"slot":"1st","loggedIn":false,"limits":[{"scope":"sonnet","resetAt":"2026-12-09T10:00:00Z","limitId":"observed"}],"seats":[]}],"allLimited":[{"scope":"sonnet"}]"#
        let decoder = JSONDecoder()
        let older = try decoder.decode(HarnessAccounts.self, from: Data((base + "}").utf8))
        let clear = try decoder.decode(HarnessAccounts.self, from: Data((base + #", "knownLimited":[]}"#).utf8))
        let held = try decoder.decode(HarnessAccounts.self, from: Data((base + #", "knownLimited":[{"scope":"all","resetAt":null}]}"#).utf8))
        XCTAssertNil(older.knownLimited)
        XCTAssertEqual(clear.knownLimited, [])
        XCTAssertEqual(held.slots.first?.limits.first?.limitId, "observed")

        let claude = RateLimitFallbackStep(harness: .claude, model: "claude-sonnet-4-6")
        let codex = RateLimitFallbackStep(harness: .codex, model: "codex-home")
        let cursor = RateLimitFallbackStep(harness: .cursor, model: "cursor-available")
        let claudeHome = RateLimitFallbackPattern(steps: [claude, cursor])
        XCTAssertNil(claudeHome.activeStep(in: [older]))
        XCTAssertNil(claudeHome.activeStep(in: [clear]), "Display-only slot limits cannot trigger the highlight")
        XCTAssertEqual(claudeHome.activeStep(in: [held]), 1, "The authoritative hold includes legacy first-slot use")

        let codexHome = RateLimitFallbackPattern(steps: [codex, claude, cursor])
        let limitedCodex = account(.codex, limits: ["all"])
        XCTAssertNil(codexHome.activeStep(in: [limitedCodex, older]), "An unknown earlier step makes the active row indeterminate")
        XCTAssertEqual(codexHome.activeStep(in: [limitedCodex, clear]), 1)
        XCTAssertEqual(codexHome.activeStep(in: [limitedCodex, held]), 2)
    }

    func testGeminiWebIsAHomeOnlyChoiceAndRoundTrips() throws {
        let step = try JSONDecoder().decode(RateLimitFallbackStep.self, from: Data(#"{"harness":"gemini-web","model":"m"}"#.utf8))
        XCTAssertEqual(step.harness, .geminiWeb)
        XCTAssertEqual(try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(step)), ["harness": "gemini-web", "model": "m"])

        let listed = try JSONDecoder().decode([String: HarnessModels].self, from: Data(#"{"gemini-web":{"models":[],"efforts":[]}}"#.utf8))
        let clis: [RateLimitFallbackHarness] = [.claude, .codex, .grok, .cursor, .antigravity]
        XCTAssertEqual(RateLimitFallbackHarness.choices(home: true, catalog: listed, current: .claude), clis + [.geminiWeb])
        XCTAssertEqual(RateLimitFallbackHarness.choices(home: true, catalog: [:], current: .geminiWeb), clis + [.geminiWeb])
        XCTAssertEqual(RateLimitFallbackHarness.choices(home: true, catalog: [:], current: .claude), clis)
        XCTAssertEqual(RateLimitFallbackHarness.choices(home: false, catalog: listed, current: .geminiWeb), clis)
    }

    func testGeminiWebStepMatchesTheBareModelScope() {
        let pattern = RateLimitFallbackPattern(steps: [.init(harness: .geminiWeb, model: "4-carbon"),
                                                       .init(harness: .codex, model: "codex-home")])
        XCTAssertEqual(pattern.activeStep(in: [account(.geminiWeb, limits: ["model:carbon"])]), 1)
        XCTAssertEqual(pattern.activeStep(in: [account(.geminiWeb, limits: ["all"])]), 1)
        XCTAssertNil(pattern.activeStep(in: [account(.geminiWeb, limits: ["model:neon"])]))
        let noModel = RateLimitFallbackPattern(steps: [.init(harness: .geminiWeb, model: "gemini-web"), pattern.steps[1]])
        XCTAssertNil(noModel.activeStep(in: [account(.geminiWeb, limits: ["model:gemini-web"])]))
    }

    /// opencode-seat.md "Rate-limit fallback": offered when listed or saved; a limit covers every model of one fuel.
    func testOpenCodeStepIsOfferedWhenListedAndMatchesItsFuelScope() throws {
        let listed = try JSONDecoder().decode([String: HarnessModels].self, from: Data(#"{"opencode":{"models":[],"efforts":[]}}"#.utf8))
        for home in [true, false] {
            XCTAssertTrue(RateLimitFallbackHarness.choices(home: home, catalog: listed, current: .claude).contains(.opencode))
            XCTAssertTrue(RateLimitFallbackHarness.choices(home: home, catalog: [:], current: .opencode).contains(.opencode))
            XCTAssertFalse(RateLimitFallbackHarness.choices(home: home, catalog: [:], current: .claude).contains(.opencode))
        }
        let pattern = RateLimitFallbackPattern(steps: [.init(harness: .opencode, model: "google-ai-plan/m"),
                                                       .init(harness: .opencode, model: "google/m")])
        XCTAssertEqual(pattern.activeStep(in: [account(.opencode, limits: ["trial"])]), 1)
        XCTAssertNil(pattern.activeStep(in: [account(.opencode, limits: ["credit"])]))
        XCTAssertNil(pattern.activeStep(in: [account(.opencode, limits: ["trial", "credit"])]))
        // The key switch is off when a read catalog lists no google/ model: that target is skipped.
        XCTAssertNil(pattern.activeStep(in: [account(.opencode, limits: ["trial"])], catalog: listed))
        let keyOn = try JSONDecoder().decode([String: HarnessModels].self, from: Data(#"{"opencode":{"models":[{"id":"google/m","label":"m","efforts":[],"fast":false}],"efforts":[]}}"#.utf8))
        XCTAssertEqual(pattern.activeStep(in: [account(.opencode, limits: ["trial"])], catalog: keyOn), 1)
    }

    private func account(_ harness: RateLimitFallbackHarness, limits: [String] = [], known: [KnownLimitedScope]? = nil) -> HarnessAccounts {
        .init(harness: harness.rawValue,
              slots: [.init(slot: "1st", loggedIn: nil, label: nil, history: nil,
                            limits: limits.map { .init(scope: $0, resetAt: nil) }, seats: [])],
              allLimited: nil, knownLimited: known)
    }

    private func pattern(effort: String?) -> RateLimitFallbackPattern {
        .init(steps: [.init(harness: .claude, model: "sonnet", reasoningEffort: effort)])
    }
}
