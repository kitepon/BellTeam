import XCTest
@testable import BellBot

final class LightMemberListTests: XCTestCase {
    private static let item = #"{"id":"bot-a","name":"A","displayName":"A","harness":"codex","model":"","reasoningEffort":"","fastMode":false,"color":"violet","position":"","online":true}"#

    private func decode(_ json: String) throws -> Bot { try JSONDecoder().decode(Bot.self, from: Data(json.utf8)) }

    func testListWithoutTheFourTextsDecodesAsNotLoaded() throws {
        let bot = try decode(Self.item)
        XCTAssertFalse(bot.profileLoaded)
        XCTAssertEqual(bot.personality, "")
    }

    func testLaterListReadKeepsLoadedTexts() throws {
        let light = try decode(Self.item)
        let loaded = light.with(BotProfileTexts(profileText: "p", personality: "q", speechStyle: "s", role: "r"))
        XCTAssertEqual(light.keepingTexts(of: loaded), loaded)
        XCTAssertFalse(light.keepingTexts(of: light).profileLoaded)
    }

    @MainActor
    func testEditorCannotSaveTextsThatWereNotLoaded() throws {
        let light = try decode(Self.item)
        XCTAssertFalse(BotEditor.textsReady(initial: light, read: false))
        XCTAssertTrue(BotEditor.textsReady(initial: light, read: true))
        XCTAssertTrue(BotEditor.textsReady(initial: nil, read: false))
    }

    func testNotModifiedKeepsTheListAndAnotherTokenDoesNotReuseIt() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ETagProtocol.self]
        let api = BellAPI(baseURL: URL(string: "https://light.example"), session: URLSession(configuration: configuration))
        ETagProtocol.sent = []
        let path = "/api/bots?avatar=omit&profile=omit"
        let first: [String: String] = try await api.get(path, conditional: true)
        let second: [String: String] = try await api.get(path, conditional: true)
        XCTAssertEqual(second, first)
        api.sessionToken = "other"
        let _: [String: String] = try await api.get(path, conditional: true)
        XCTAssertEqual(ETagProtocol.sent, [nil, "\"v1\"", nil])
    }
}

private final class ETagProtocol: URLProtocol {
    static var sent: [String?] = []

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let tag = request.value(forHTTPHeaderField: "If-None-Match")
        Self.sent.append(tag)
        let response = HTTPURLResponse(url: request.url!, statusCode: tag == nil ? 200 : 304, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json", "ETag": "\"v1\""])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        if tag == nil { client?.urlProtocol(self, didLoad: Data(#"{"a":"b"}"#.utf8)) }
        client?.urlProtocolDidFinishLoading(self)
    }
}
