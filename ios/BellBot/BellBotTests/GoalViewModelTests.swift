import XCTest
@testable import BellBot

@MainActor
final class GoalViewModelTests: XCTestCase {
    func testAnUnconfirmedChangeHidesTheValuesAndSendsNothingUntilARead() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [GoalAnswers.self]
        let api = BellAPI(baseURL: URL(string: "https://goals.test.invalid")!, session: URLSession(configuration: configuration),
                          diagnostics: BellDiagnostics(onReport: { _, _, _, _ in }))
        let store = AppStore(api: api, webDataStore: .nonPersistent())
        let goals = GoalViewModel()
        func read(_ status: Int) async {
            GoalAnswers.answer = (status, #"{"goals":[\#(GoalAnswers.snapshot)]}"#)
            await goals.loadList(store: store, context: .capture(trigger: "test", viewPhase: nil, diagnostics: api.diagnostics))
        }

        await read(500)
        XCTAssertFalse(goals.loaded)
        XCTAssertTrue(goals.needsRefresh)
        await read(200)
        XCTAssertTrue(goals.loaded)
        XCTAssertEqual(goals.currentSnapshots.count, 1)

        GoalAnswers.answer = (200, #"{"outcome":"unconfirmed","snapshot":\#(GoalAnswers.snapshot)}"#)
        GoalAnswers.posts = 0
        let snapshot = try XCTUnwrap(goals.currentSnapshot(for: "bot-a"))
        for _ in 0..<2 { await goals.run(snapshot, action: "pause", store: store) }
        XCTAssertEqual(GoalAnswers.posts, 1)
        XCTAssertTrue(goals.loaded)
        XCTAssertFalse(goals.mutating)
        XCTAssertTrue(goals.currentSnapshots.isEmpty)

        await read(200)
        XCTAssertFalse(goals.needsRefresh)
        XCTAssertFalse(goals.loading)
        XCTAssertNil(goals.errorText)
    }
}

private final class GoalAnswers: URLProtocol {
    static let snapshot = #"{"botId":"bot-a","availability":"available","capabilities":{"inspect":true,"create":true,"edit":true,"pause":true,"resume":true,"clear":true},"fieldCapabilities":{"create":{"objective":true,"tokenBudget":true,"combined":true},"edit":{"objective":true,"tokenBudget":true,"combined":true}},"binding":{"sessionId":"s","launchId":"l","threadId":"t"}}"#
    static var answer = (200, "")
    static var posts = 0
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        if request.httpMethod == "POST" { Self.posts += 1 }
        let response = HTTPURLResponse(url: request.url!, statusCode: Self.answer.0, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(Self.answer.1.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
