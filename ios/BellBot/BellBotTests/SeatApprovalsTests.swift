import XCTest
@testable import BellBot

/// 席の許可待ち: 本体の契約の形を読み、言葉がWindows・Linux・Androidと同じことを固定する（docs/architecture/modules/apple/seat-approvals.md）。
final class SeatApprovalsTests: XCTestCase {
    func testTheContractShapeDecodesWithAndWithoutACommand() throws {
        let json = """
        {"approvals":[
          {"id":"sa-bot-1-abc-1","botId":"bot-1","botName":"ブレディ","harness":"claude","tool":"Bash","command":"rm -rf build","reason":"harness asks","since":"2026-11-24T06:00:00Z",
           "choices":[{"decision":"approve_once","label":"1回だけ許可する"},{"decision":"deny","label":"許可しない"}],"card":"none"},
          {"id":"sa-bot-2-def-2","botId":"bot-2","botName":"B","harness":"claude","tool":null,"command":null,"reason":null,"since":1,
           "choices":[{"decision":"approve_once","label":"1回だけ許可する"},{"decision":"deny","label":"許可しない"}],"card":"filed"}
        ]}
        """
        struct List: Decodable { let approvals: [SeatApproval] }
        let decoder = JSONDecoder(); decoder.keyDecodingStrategy = .convertFromSnakeCase
        let list = try decoder.decode(List.self, from: Data(json.utf8)).approvals
        XCTAssertEqual(list.map(\.id), ["sa-bot-1-abc-1", "sa-bot-2-def-2"])
        XCTAssertEqual(list[0].command, "rm -rf build")
        XCTAssertNil(list[1].command)
        XCTAssertEqual(list[0].choices.map(\.label), ["1回だけ許可する", "許可しない"])
        XCTAssertEqual(list[0].source, "Bash · Claude Code")
        XCTAssertEqual(list[1].source, "Claude Code", "no tool: just the harness")
    }

    func testTheWordsAreTheSharedOnes() {
        XCTAssertEqual(SeatApprovalsModel.Words.heading, "承認を待っています")
        XCTAssertEqual(SeatApprovalsModel.Words.badge, "承認待ち")
        XCTAssertEqual(SeatApprovalsModel.Words.seeScreen, "Botの画面を見てください")
        XCTAssertEqual(SeatApprovalsModel.Words.closed, "別の場所で答えられたか、もう承認待ちではありません。")
        XCTAssertEqual(SeatApprovalsModel.Words.failed, "いまは送れませんでした。もう一度押してください。")
        XCTAssertEqual(SeatApprovalsModel.Words.sending, "答えを送っています…")
    }

    func testTheSeatApprovalsTopicIsAKnownEventTopic() {
        let event = BellEvent(payload: ["type": "messages", "all": false, "topics": ["seat_approvals"], "botIds": ["bot-1"], "roomIds": []], eventName: nil)
        guard case .targeted(let topics, let bots, _) = event.scope else { return XCTFail("seat_approvals must stay a targeted event") }
        XCTAssertEqual(topics, [.seatApprovals]); XCTAssertEqual(bots, ["bot-1"])
    }

    // MARK: one card's life (seat-approval.machine.json)

    private static let waiting = #"{"approvals":[{"id":"sa-1","botId":"bot-1","harness":"claude","choices":[{"decision":"deny","label":"許可しない"}]}]}"#

    @MainActor
    private func makeModel() async throws -> (SeatApprovalsModel, BellAPI, SeatApproval) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SeatApprovalsProtocol.self]
        let api = BellAPI(baseURL: URL(string: "https://seat-approvals.test.invalid")!, session: URLSession(configuration: configuration),
                          diagnostics: BellDiagnostics(onReport: { _, _, _, _ in }), cookieStorage: configuration.httpCookieStorage!)
        SeatApprovalsProtocol.reset(list: Self.waiting)
        let model = SeatApprovalsModel()
        try await model.refresh(api: api)
        return (model, api, try XCTUnwrap(model.items.first))
    }

    @MainActor
    func testASecondPressWhileSendingIsNothingAndAnAnsweredCardIsGone() async throws {
        let (model, api, approval) = try await makeModel()
        SeatApprovalsProtocol.reset(list: #"{"approvals":[]}"#)
        let first = Task { await model.answer(approval, decision: "deny", api: api) }
        while model.sending.isEmpty { await Task.yield() }
        await model.answer(approval, decision: "deny", api: api)
        await first.value
        XCTAssertEqual(SeatApprovalsProtocol.posts, 1)
        XCTAssertEqual(model.items, []); XCTAssertEqual(model.sending, []); XCTAssertEqual(model.failures, []); XCTAssertEqual(model.notices, [:])
    }

    @MainActor
    func testAFailedAnswerKeepsTheCardAndTheNextPressSendsAgain() async throws {
        let (model, api, approval) = try await makeModel()
        SeatApprovalsProtocol.reset(answer: 502, list: Self.waiting)
        await model.answer(approval, decision: "deny", api: api)
        XCTAssertEqual(model.items.map(\.id), ["sa-1"]); XCTAssertEqual(model.sending, []); XCTAssertEqual(model.failures, ["sa-1"])
        SeatApprovalsProtocol.reset(answer: 409, list: #"{"approvals":[]}"#)
        await model.answer(approval, decision: "deny", api: api)
        XCTAssertEqual(SeatApprovalsProtocol.posts, 1)
        XCTAssertEqual(model.items, []); XCTAssertEqual(model.failures, [])
        XCTAssertEqual(model.notices, ["bot-1": SeatApprovalsModel.Words.closed])
    }

    @MainActor
    func testAFailureIsForgottenWhenTheListNoLongerHoldsTheApproval() async throws {
        let (model, api, approval) = try await makeModel()
        SeatApprovalsProtocol.reset(answer: 502, list: Self.waiting)
        await model.answer(approval, decision: "deny", api: api)
        SeatApprovalsProtocol.reset(list: #"{"approvals":[]}"#)
        try await model.refresh(api: api)
        XCTAssertEqual(model.failures, [])
        SeatApprovalsProtocol.reset(list: Self.waiting)
        try await model.refresh(api: api)
        XCTAssertEqual(model.failures, [], "the card comes back waiting")
    }
}

private final class SeatApprovalsProtocol: URLProtocol {
    private static let lock = NSLock()
    private static var answer = 200, list = "", count = 0
    static var posts: Int { lock.withLock { count } }
    static func reset(answer: Int = 200, list: String) { lock.withLock { (self.answer, self.list, count) = (answer, list, 0) } }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "seat-approvals.test.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, body): (Int, String) = Self.lock.withLock {
            guard request.httpMethod == "POST" else { return (200, Self.list) }
            Self.count += 1
            return (Self.answer, #"{"status":"answered"}"#)
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
