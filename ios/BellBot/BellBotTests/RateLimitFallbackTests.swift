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

    private func pattern(effort: String?) -> RateLimitFallbackPattern {
        .init(steps: [.init(harness: .claude, model: "sonnet", reasoningEffort: effort)])
    }
}
