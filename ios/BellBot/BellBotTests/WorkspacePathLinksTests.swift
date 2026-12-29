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

    func testRelativePathsNeedASlashAndAKnownExtension() {
        let out = WorkspacePathLinks.linkify("見て docs/plan.md と `src/workspace/panel-html.mjs` と iOS/Mac と A/B と a/b.zzz と https://example.com/a/b.md と plan.md")
        XCTAssertEqual(out, "見て \(link("docs/plan.md")) と \(link("src/workspace/panel-html.mjs", code: true)) と iOS/Mac と A/B と a/b.zzz と https://example.com/a/b.md と plan.md")
    }

    func testFileLinkOpensItsDecodedPathWithoutTheLineFragment() throws {
        let url = try XCTUnwrap(URL(string: "file:///srv/bellteam/a%20b/plan.md#L10-L20"))
        XCTAssertEqual(WorkspacePathLinks.path(from: url), "/srv/bellteam/a b/plan.md")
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

final class WorkspacePanelFrameTests: XCTestCase {
    private let server = URL(string: "http://bell.local:8790/api/workspace/panel/open?ticket=t&close=1")!
    private func url(_ text: String) -> URL { URL(string: text)! }

    func testOnlyThePanelWithCloseOnTheSameOriginHidesTheHeader() {
        XCTAssertTrue(WorkspacePanelFrame.isPanel(url("http://bell.local:8790/api/workspace/panel/?botId=b&close=1"), server: server))
        for page in ["http://bell.local:8790/api/workspace/panel/?botId=b", "http://bell.local:8790/api/workspace/panel/open?close=1",
                     "http://other.local:8790/api/workspace/panel/?close=1", "http://bell.local:8791/api/workspace/panel/?close=1",
                     "https://bell.local:8790/api/workspace/panel/?close=1"] {
            XCTAssertFalse(WorkspacePanelFrame.isPanel(url(page), server: server), page)
        }
        XCTAssertFalse(WorkspacePanelFrame.isPanel(nil, server: server))
    }

    func testCloseAddressIsSameOriginOnly() {
        XCTAssertTrue(WorkspacePanelFrame.isClose(url("http://bell.local:8790/api/workspace/panel/close"), server: server))
        XCTAssertFalse(WorkspacePanelFrame.isClose(url("http://other.local/api/workspace/panel/close"), server: server))
        XCTAssertFalse(WorkspacePanelFrame.isClose(url("http://bell.local:8790/api/workspace/panel/"), server: server))
    }
}
