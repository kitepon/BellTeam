import Foundation
import XCTest
@testable import BellBot

/// Composer model pill: the fallback model and effort while `activeFallback` is set; the configured ones otherwise.
final class ActiveFallbackTests: XCTestCase {
    private func bot(_ extra: String) throws -> Bot {
        let body = """
        {"id":"a","name":"a","displayName":"a","harness":"claude","model":"opus","reasoningEffort":"high","fastMode":false,
         "color":"indigo","profileText":"","personality":"","speechStyle":"","position":"","role":"","avatar":"","online":true,"recent":null\(extra)}
        """
        return try JSONDecoder().decode(Bot.self, from: Data(body.utf8))
    }

    func testOlderBodyShowsConfiguredModel() throws {
        let b = try bot("")
        XCTAssertNil(b.activeFallback)
        XCTAssertEqual(b.modelPillText, "opus · \(EffortText.label("high"))")
    }

    func testFallbackShowsFallbackModelAndEffort() throws {
        let b = try bot(#","activeFallback":{"harness":"codex","model":"gpt-5","reasoningEffort":"low"}"#)
        XCTAssertEqual(b.activeFallback, ActiveFallback(harness: "codex", model: "gpt-5", reasoningEffort: "low"))
        XCTAssertEqual(b.modelPillText, "gpt-5 · \(EffortText.label("low"))")
    }

    func testFallbackWithoutEffortShowsNoEffortAndNullIsAbsent() throws {
        XCTAssertEqual(try bot(#","activeFallback":{"harness":"codex","model":"gpt-5"}"#).modelPillText, "gpt-5")
        XCTAssertNil(try bot(#","activeFallback":null"#).activeFallback)
    }
}
