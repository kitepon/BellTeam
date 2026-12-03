import Foundation
import XCTest
@testable import BellBot

/// 禁止ルール: the GET body read, the words of level and when, and the PUT answers (200 / 409 / 422 keep their bodies; other statuses are errors).
final class RatchetRulesTests: XCTestCase {
    private let rule = #"{"id":"no-force-push","level":"enforce","when":"run","say":"強制pushはしない","fix":"通常のpushにする","match":"x","ok":["git push"],"bad":["git push -f"]}"#

    func testReadsBuiltinAndCustomWithTheHash() throws {
        let json = #"{"builtin":{"text":"b","rules":[\#(rule)]},"custom":{"text":"","hash":"none","rules":[]}}"#
        let snapshot = try JSONDecoder().decode(RatchetRulesSnapshot.self, from: Data(json.utf8))
        XCTAssertEqual(snapshot.builtin.rules.map(\.id), ["no-force-push"])
        XCTAssertEqual(snapshot.expect, "none", "ファイル無しの版は none を expect に使う")
        let rule = snapshot.builtin.rules[0]
        XCTAssertEqual([rule.levelLabel, rule.whenLabel], ["止める", "実行する時"])
        XCTAssertEqual(RatchetRule.decode(#"{"id":"x","level":"future","when":"later"}"#).levelLabel, "future", "知らない語はそのまま")
    }

    func testSaveAnswersKeepTheirBodies() throws {
        let saved = try RatchetSaveOutcome.read(status: 200, data: Data(#"{"ok":true,"hash":"h2","rules":[\#(rule)]}"#.utf8))
        guard case .saved(let result) = saved else { return XCTFail("200 is a save") }
        XCTAssertEqual(result.hash, "h2")
        XCTAssertEqual(try RatchetSaveOutcome.read(status: 409, data: Data(#"{"error":"RATCHET_RULES_CONFLICT","hash":"h3"}"#.utf8)), .conflict)
        let invalid = try RatchetSaveOutcome.read(status: 422, data: Data(#"{"error":"RATCHET_RULES_INVALID","errors":[{"code":"bad-regex","line":3,"message":"正規表現が不正です"}]}"#.utf8))
        guard case .invalid(let errors) = invalid else { return XCTFail("422 is invalid") }
        XCTAssertEqual(errors.map(\.sentence), ["3行目: 正規表現が不正です"])
        XCTAssertEqual(RatchetRuleError(code: "x", line: nil, message: "全体の問題").sentence, "全体の問題")
    }

    func testOtherStatusesAreErrors() {
        XCTAssertThrowsError(try RatchetSaveOutcome.read(status: 503, data: Data(#"{"error":"RATCHET_RULES_UNAVAILABLE"}"#.utf8))) {
            XCTAssertEqual(($0 as? BellAPIError)?.errorDescription, BellAPIError.guidance(503))
        }
        XCTAssertThrowsError(try RatchetSaveOutcome.read(status: 401, data: Data())) {
            XCTAssertTrue(BellAPIError.isAuthenticationError($0))
        }
    }
}

private extension RatchetRule {
    static func decode(_ json: String) -> RatchetRule { try! JSONDecoder().decode(RatchetRule.self, from: Data(json.utf8)) }
}
