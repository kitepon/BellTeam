import Foundation
import XCTest
@testable import BellBot

/// workspace-panel client: server file paths in a message become links; other text stays as it is.
final class WorkspacePathLinksTests: XCTestCase {
    private func link(_ path: String, code: Bool = false) -> String {
        let label = code ? "`\(path)`" : path
        return "[\(label)](\(WorkspacePathLinks.url(for: path)))"
    }

    func testPathsBecomeLinksAndOtherTextStaysPlain() {
        let out = WorkspacePathLinks.linkify("見て /srv/bellteam/a.md と `/home/bell/x/y.txt` と https://example.com/a/b と /tmp と 末尾 /srv/z/q.")
        XCTAssertEqual(out, "見て \(link("/srv/bellteam/a.md")) と \(link("/home/bell/x/y.txt", code: true)) と https://example.com/a/b と /tmp と 末尾 \(link("/srv/z/q")).")
    }

    func testFencedCodeAndExistingLinksAreLeftAlone() {
        let text = "```\n/srv/a/b\n```\n[x](/srv/a/b) `ls /srv/a/b`"
        XCTAssertEqual(WorkspacePathLinks.linkify(text), text)
    }

    func testLinkRoundTripsToThePath() throws {
        let path = "/srv/a b/(c)/日本語.md"
        let url = try XCTUnwrap(URL(string: WorkspacePathLinks.url(for: path)))
        XCTAssertEqual(WorkspacePathLinks.path(from: url), path)
        XCTAssertNil(WorkspacePathLinks.path(from: URL(string: "https://example.com/a/b")!))
    }
}
