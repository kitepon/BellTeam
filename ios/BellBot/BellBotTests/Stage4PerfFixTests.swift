import WebKit
import XCTest
@testable import BellBot

/// Stage-4 F74 / F75 / F78 (docs/architecture/modules/apple/conversation.md).
@MainActor
final class Stage4PerfFixTests: XCTestCase {
    private func message(_ text: String, extra: String = "") throws -> TimelineMessage {
        let json = #"{"id":"m","at":"2026-12-26T00:00:00Z","direction":"incoming","message":"\#(text)"\#(extra)}"#
        let decoder = JSONDecoder(); decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(TimelineMessage.self, from: Data(json.utf8))
    }

    func testPrewarmUsesTheStringsTheRowShows() throws {
        let two = try message(#"一行目\n二行目"#)
        XCTAssertEqual(two.bodySources(isRoom: true), ["一行目", "二行目"])
        XCTAssertEqual(two.bodySources(isRoom: false), ["一行目\n二行目"])
        let thinking = try message("", extra: #","kind":"machine_event","machine_event":{"view":"thinking","text":"考え"}"#)
        XCTAssertEqual(thinking.bodySources(isRoom: false), [])
        let bubble = try message("", extra: #","kind":"machine_event","machine_event":{"view":"words","bubble":true,"text":"答え\n続き"}"#)
        XCTAssertEqual(bubble.bodySources(isRoom: true), ["答え", "続き"])
    }

    func testRememberedLinksMatchLinkify() {
        let source = "見て ios/BellBot/project.yml を"
        XCTAssertEqual(WorkspacePathLinks.linked(source), WorkspacePathLinks.linkify(source))
        XCTAssertEqual(WorkspacePathLinks.linked(source), WorkspacePathLinks.linkify(source))
    }

    func testPanelCacheKeyCarriesTheLanguageInForce() {
        addTeardownBlock { @MainActor in AppLanguage.select(nil) }
        func key() -> String { PanelWebCache.key(botId: "a", roomId: nil, rail: "right") }
        AppLanguage.select("ja")
        let japanese = key()
        AppLanguage.select("en")
        XCTAssertNotEqual(key(), japanese)
        AppLanguage.select("ja")
        XCTAssertEqual(key(), japanese)
    }

    func testPanelCacheKeepsTwoAndReadsAgainForANewLinkOrAnOldPage() {
        let cache = PanelWebCache()
        let url = URL(string: "about:blank")!
        func page(_ key: String, _ id: UUID = UUID()) -> PanelWebCache.Panel {
            let panel = PanelWebCache.Panel(url: url, key: key, requestID: id, webDataStore: .nonPersistent())
            cache.insert(panel)
            return panel
        }
        let first = UUID()
        _ = page("a||", first)
        _ = page("b||")
        XCTAssertNotNil(cache.panel(for: "a||", requestID: first, navigates: true), "a restored request reuses its page")
        _ = page("c||")
        XCTAssertEqual(Set(cache.panels.keys), ["a||", "c||"], "the least recently used goes")
        XCTAssertNil(cache.panel(for: "a||", requestID: UUID(), navigates: true), "a new link is read again")
        XCTAssertNil(cache.panel(for: "c||", requestID: UUID(), navigates: false, now: Date().addingTimeInterval(PanelWebCache.lifetime)))
        _ = page("d||")
        cache.prune(keeping: ["x"])
        XCTAssertTrue(cache.panels.isEmpty)
    }
}
