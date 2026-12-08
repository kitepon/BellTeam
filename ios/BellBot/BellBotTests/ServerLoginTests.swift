import Foundation
import LoginBilling
import XCTest
@testable import BellBot

/// サーバーへのログイン契約（app-sessions.md 7章）: トークンは確定した401だけが消し、503は残して読み直す。
@MainActor
final class ServerLoginTests: XCTestCase {
    override func setUp() { ServerLoginProtocol.reset() }

    private func makeAPI(token: String? = nil) -> BellAPI {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ServerLoginProtocol.self]
        let api = BellAPI(baseURL: URL(string: "https://server-login.test.invalid")!, session: URLSession(configuration: configuration),
                          diagnostics: BellDiagnostics(onReport: { _, _, _, _ in }), cookieStorage: configuration.httpCookieStorage!)
        api.sessionToken = token
        return api
    }

    private func waitUntil(_ what: String, _ condition: () -> Bool) async {
        for _ in 0..<400 where !condition() { try? await Task.sleep(nanoseconds: 5_000_000) }
        XCTAssertTrue(condition(), what)
    }

    func testBearerTokenIsSentOnEveryRequest() async throws {
        ServerLoginProtocol.script["GET /api/session"] = [.json(200, #"{"authenticated":true,"authMode":"local","login":{"capability":true,"bound":true,"enforced":true},"sessionId":"s1"}"#)]
        let session: SessionResponse = try await makeAPI(token: "tok-1").get("/api/session")
        XCTAssertEqual(session.sessionId, "s1")
        XCTAssertEqual(ServerLoginProtocol.authorization.first, "Bearer tok-1")
    }

    func testForbiddenKeepsTheSessionAndOnly401IsAuthExpiry() async {
        ServerLoginProtocol.script["GET /api/x"] = [.json(403, #"{"error":"FORBIDDEN"}"#), .json(401, #"{"error":"UNAUTHORIZED"}"#), .json(403, "{}")]
        let api = makeAPI(token: "tok")
        do { let _: SessionResponse = try await api.get("/api/x"); XCTFail("403") } catch { XCTAssertFalse(BellAPIError.isAuthenticationError(error), "403 FORBIDDEN is not an auth expiry") }
        do { let _: SessionResponse = try await api.get("/api/x"); XCTFail("401") } catch { XCTAssertTrue(BellAPIError.isAuthenticationError(error)) }
        api.sessionToken = nil
        do { let _: SessionResponse = try await api.get("/api/x"); XCTFail("403 gateway") } catch { XCTAssertTrue(BellAPIError.isAuthenticationError(error), "without a session the gateway's 403 stays an auth expiry") }
    }

    func testWrongConsoleCodeShowsTheReasonAndKeepsTheScreen() async {
        ServerLoginProtocol.script["POST /api/login/console"] = [.json(403, #"{"error":"LOGIN_CODE_INVALID"}"#)]
        let model = ServerLoginModel(api: makeAPI()) { _, _ in XCTFail("トークンは来ない") }
        await model.submitConsole(code: "AAAA-BBBB-CCCCC")
        XCTAssertFalse(model.busy)
        XCTAssertEqual(model.errorText, "コードが違うか、すでに使われています。")
    }

    func testConsoleCodeLogsIn() async {
        ServerLoginProtocol.script["POST /api/login/console"] = [.json(200, #"{"status":"approved","sessionId":"s5","token":"tc"}"#)]
        var received: [String] = []
        let model = ServerLoginModel(api: makeAPI()) { token, _ in received.append(token) }
        await model.submitConsole(code: " AAAA-BBBB-CCCCC ")
        await waitUntil("token") { !received.isEmpty }
        XCTAssertEqual(received, ["tc"])
        let sent = ServerLoginProtocol.bodies["POST /api/login/console"]?.first.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: String] }
        XCTAssertEqual(sent, ["code": "AAAA-BBBB-CCCCC", "kind": "apple"])
    }

    func testHomeServerTakesTheConsoleCodeOnTheHomeWire() async {
        ServerLoginProtocol.script["POST /api/home/login/console"] = [.json(200, #"{"token":"th","sessionId":"h5"}"#)]
        var received: [(String, String?)] = []
        let model = ServerLoginModel(api: makeAPI(), home: true) { received.append(($0, $1)) }
        await model.submitConsole(code: "AAAA-BBBB-CCCCC")
        XCTAssertEqual(received.first?.0, "th")
        XCTAssertEqual(received.first?.1, "h5")
        let sent = ServerLoginProtocol.bodies["POST /api/home/login/console"]?.first.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: String] }
        XCTAssertEqual(sent, ["code": "AAAA-BBBB-CCCCC"], "the home wire takes the code only")
    }

    func testUnauthenticatedProbeOfASessionServerOpensTheLoginScreen() async {
        ServerLoginProtocol.script["GET /api/session"] = [.json(200, #"{"authenticated":false,"authMode":"local","login":{"capability":true,"bound":true,"enforced":true}}"#)]
        let store = AppStore(api: makeAPI(token: "old"))
        await store.bootstrap()
        if case .serverLogin = store.phase {} else { XCTFail("サーバーに入る画面へ進む") }
        XCTAssertNotNil(store.serverLogin)
    }

    func testOldServerWithoutLoginKeepsTheExistingPath() async {
        ServerLoginProtocol.script["GET /api/session"] = [.json(200, #"{"authenticated":false,"authMode":"cloudflare"}"#)]
        let store = AppStore(api: makeAPI())
        await store.bootstrap()
        if case .signIn = store.phase {} else { XCTFail("従来のAccess経路へ進む") }
    }

    func testRequestsApproveDenyAndRefresh() async {
        ServerLoginProtocol.script["GET /api/login/requests"] = [.json(200, #"{"requests":[{"loginId":"R1","kind":"windows","networkClass":"unknown","requestedAt":"2026-11-21T13:00:00.000Z","expiresAt":"2026-11-21T13:05:00.000Z"}]}"#),
                                                                 .json(200, #"{"requests":[]}"#)]
        ServerLoginProtocol.script["GET /api/sessions"] = [.json(200, #"{"sessions":[{"id":"s1","kind":"apple","origin":"phone","networkClass":"lan","createdAt":"2026-11-21T12:00:00.000Z","lastUsedAt":null,"current":true},{"id":"s2","kind":"windows","origin":"added","networkClass":"unknown","createdAt":"2026-11-21T12:30:00.000Z","issuedBy":"s1","current":false}]}"#)]
        ServerLoginProtocol.script["POST /api/login/R1/approve"] = [.json(200, #"{"loginId":"R1","status":"waiting_phone"}"#)]
        let model = ServerSessionsModel(api: makeAPI(token: "t"))
        await model.refresh()
        XCTAssertEqual(model.requests.map(\.loginId), ["R1"])
        XCTAssertEqual(model.sessions.map(\.origin), ["phone", "added"])
        XCTAssertEqual(model.sessions[1].issuedBy, "s1")
        await model.approve(model.requests[0])
        XCTAssertEqual(ServerLoginProtocol.count("POST /api/login/R1/approve"), 1)
        XCTAssertTrue(model.requests.isEmpty, "許可の後は読み直す")
    }

    func testFailedApproveIsNotResentAndShowsTheReason() async {
        ServerLoginProtocol.script["GET /api/login/requests"] = [.json(200, #"{"requests":[{"loginId":"R2","kind":"web","networkClass":"lan","requestedAt":"2026-11-21T13:00:00.000Z","expiresAt":"2026-11-21T13:05:00.000Z"}]}"#)]
        ServerLoginProtocol.script["GET /api/sessions"] = [.json(200, #"{"sessions":[]}"#)]
        ServerLoginProtocol.script["POST /api/login/R2/approve"] = [.json(409, #"{"error":"LOGIN_NOT_WAITING"}"#)]
        let model = ServerSessionsModel(api: makeAPI(token: "t"))
        await model.refresh()
        await model.approve(model.requests[0])
        XCTAssertEqual(ServerLoginProtocol.count("POST /api/login/R2/approve"), 1)
        XCTAssertNotNil(model.errorText)
    }

    func testAddAppIssuesACodeOnce() async {
        ServerLoginProtocol.script["POST /api/login/code"] = [.json(200, #"{"code":"ABCD-EFGH-JKMNP","expiresAt":"2026-11-21T13:10:00.000Z"}"#)]
        let model = ServerSessionsModel(api: makeAPI(token: "t"))
        await model.issueCode()
        XCTAssertEqual(model.issued?.code, "ABCD-EFGH-JKMNP")
        model.discardCode()
        XCTAssertNil(model.issued)
        XCTAssertEqual(ServerLoginProtocol.count("POST /api/login/code"), 1)
    }

    func testHomeServerOpensTheConsoleLoginAndNeverTheSessionRoutes() async {
        ServerLoginProtocol.script["GET /api/home/session"] = [.json(200, #"{"capability":"login-billing-home/1","bound":false,"enforced":false}"#)]
        ServerLoginProtocol.script["GET /api/session"] = [.json(200, #"{"authenticated":true,"authMode":"local"}"#)]
        let store = AppStore(api: makeAPI())
        await store.bootstrap()
        if case .serverLogin = store.phase {} else { XCTFail("unbound home server: the console-code screen") }
        XCTAssertNotNil(store.serverLogin)
        XCTAssertFalse(store.usesServerSessions, "the /api/login/* routes do not exist on a home server")
    }

    private let homeRows = #"{"sessions":[{"id":"h1","kind":"account","appKind":"apple","state":"active","created":"2026-11-23T01:00:00.000Z","lastUse":"2026-11-23T02:00:00.000Z","current":true},{"id":"h2","kind":"account","appKind":"linux","state":"active","created":"2026-11-23T01:30:00.000Z","current":false},{"id":"h3","kind":"console","state":"none","created":"2026-11-23T01:40:00.000Z","current":false}]}"#

    func testHomeSessionsListShowsEveryRowWithTheRuledWords() async {
        ServerLoginProtocol.script["GET /api/home/sessions"] = [.json(200, homeRows)]
        let model = HomeSessionsModel(api: makeAPI(token: "t"))
        await model.refresh()
        XCTAssertEqual(model.rows.map(\.id), ["h1", "h2", "h3"])
        XCTAssertEqual(ServerLoginWords.summary(model.rows.count), "3台が入っています")
        XCTAssertEqual(ServerLoginWords.summary(1), "この端末だけが入っています")
        let infos = model.rows.map(DeviceRowInfo.init)
        XCTAssertEqual(infos.map(\.title), ["iPhone・iPad・Mac", "Linux", "サーバーのコンソールのコード"])
        XCTAssertEqual(infos[1].icon, .desktop)
        XCTAssertEqual(infos[2].icon, .console)
        XCTAssertNil(infos[1].originLine, "the home list has no origin or network")
        XCTAssertTrue(infos[1].times.hasPrefix("入った日時 "))
        XCTAssertFalse(infos[1].times.contains("最後に使った日時"))
    }

    func testEndingAnotherDeviceDeletesItOnceAndRereads() async {
        ServerLoginProtocol.script["GET /api/home/sessions"] = [.json(200, homeRows), .json(200, #"{"sessions":[]}"#)]
        ServerLoginProtocol.script["DELETE /api/home/sessions/h2"] = [.json(200, #"{"ok":true}"#)]
        let model = HomeSessionsModel(api: makeAPI(token: "t"))
        await model.refresh()
        await model.end(model.rows[1])
        XCTAssertEqual(ServerLoginProtocol.count("DELETE /api/home/sessions/h2"), 1)
        XCTAssertEqual(ServerLoginProtocol.count("GET /api/home/sessions"), 2, "the result is shown by re-reading")
        XCTAssertNil(model.errorText)
    }

    func testAlreadyEndedSessionIsNotAnError() async {
        ServerLoginProtocol.script["GET /api/home/sessions"] = [.json(200, homeRows), .json(200, #"{"sessions":[]}"#)]
        ServerLoginProtocol.script["DELETE /api/home/sessions/h2"] = [.json(404, #"{"error":"SESSION_NOT_FOUND"}"#)]
        let model = HomeSessionsModel(api: makeAPI(token: "t"))
        await model.refresh()
        await model.end(model.rows[1])
        XCTAssertNil(model.errorText)
        XCTAssertTrue(model.rows.isEmpty)
    }

    func testServerWithoutTheHomeContractKeepsTheOldPath() async {
        ServerLoginProtocol.script["GET /api/session"] = [.json(200, #"{"authenticated":false,"authMode":"local","login":{"capability":true,"bound":true,"enforced":true}}"#)]
        let store = AppStore(api: makeAPI(token: "old"))
        await store.bootstrap()
        XCTAssertNil(store.homeProbe)
        XCTAssertNotNil(store.serverLogin)
    }

    func testQRImageIsDrawnFromThePayload() {
        XCTAssertNotNil(ServerLoginView.qrImage("lbq1:AbCdEfGhIjKlMnOpQrStUv"))
    }

    func testAddAppNoteIsTheRuledText() {
        XCTAssertEqual(ServerLoginWords.addAppNote, "この画面のコードは1回だけ使えて、10分で切れます。購読していない人は、このコードでブラウザー版に入れます。このコードで入ったものは、このアプリが終わると一緒に終わります。")
    }

    func testServerNotReadyKeepsTheTokenAndRetries() async {
        ServerLoginProtocol.script["GET /api/session"] = [.json(503, #"{"error":"SESSION_STORE_UNAVAILABLE"}"#)]
        let api = makeAPI(token: "keep-me")
        let store = AppStore(api: api)
        await store.bootstrap()
        XCTAssertTrue(store.serverPreparing)
        XCTAssertEqual(api.sessionToken, "keep-me")
        if case .checking = store.phase {} else { XCTFail("準備中の表示のまま待つ") }
    }

    func testFailedStartupShowsTheReasonAndReadsAgainByItself() async {
        ServerLoginProtocol.script["GET /api/session"] = [
            .json(502, #"{"error":"BAD_GATEWAY"}"#),
            .json(200, #"{"authenticated":false,"authMode":"local","login":{"capability":true,"bound":true,"enforced":true}}"#)]
        let store = AppStore(api: makeAPI(token: "keep-me"))
        await store.bootstrap()
        if case .failure = store.phase {} else { XCTFail("理由を見せる失敗の画面") }
        XCTAssertFalse(store.bootstrapping)
        await waitUntil("自動で読み直して先へ進む") { if case .serverLogin = store.phase { true } else { false } }
    }

    func testReadUntilDoneReadsAgainAfterAFailure() async {
        var calls = 0
        await AppStore.readUntilDone { calls += 1; return calls == 2 }
        XCTAssertEqual(calls, 2)
    }

    func testLocalServerProbeReturnsTrueForReachableStatusesAndFalseForServerError() async {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ServerLoginProtocol.self]
        let session = URLSession(configuration: configuration)
        let baseURL = URL(string: "https://server-login.test.invalid")!

        ServerLoginProtocol.script["GET /api/session"] = [
            .json(200, #"{"authenticated":false,"authMode":"local"}"#),
            .json(401, #"{"error":"UNAUTHORIZED"}"#),
            .json(503, #"{"error":"UNAVAILABLE"}"#),
        ]
        let ok = await LocalServerProbe.isReachable(baseURL: baseURL, session: session)
        let authRequired = await LocalServerProbe.isReachable(baseURL: baseURL, session: session)
        let unavailable = await LocalServerProbe.isReachable(baseURL: baseURL, session: session)
        XCTAssertTrue(ok)
        XCTAssertTrue(authRequired)
        XCTAssertFalse(unavailable)
        XCTAssertEqual(ServerLoginProtocol.count("GET /api/session"), 3)
    }
}

private final class ServerLoginProtocol: URLProtocol {
    enum Reply { case json(Int, String, retryAfter: String? = nil) }
    private static let lock = NSLock()
    nonisolated(unsafe) static var script: [String: [Reply]] = [:]
    nonisolated(unsafe) private static var counts: [String: Int] = [:]
    nonisolated(unsafe) static var authorization: [String] = []
    nonisolated(unsafe) static var bodies: [String: [String]] = [:]

    static func reset() { lock.lock(); script = [:]; counts = [:]; authorization = []; bodies = [:]; lock.unlock() }
    static func count(_ key: String) -> Int { lock.lock(); defer { lock.unlock() }; return counts[key, default: 0] }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "server-login.test.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let key = "\(request.httpMethod ?? "GET") \(request.url!.path)"
        Self.lock.lock()
        Self.counts[key, default: 0] += 1
        if let auth = request.value(forHTTPHeaderField: "Authorization") { Self.authorization.append(auth) }
        if let stream = request.httpBodyStream {
            stream.open(); defer { stream.close() }
            var data = Data(); var buffer = [UInt8](repeating: 0, count: 4096)
            while stream.hasBytesAvailable { let n = stream.read(&buffer, maxLength: buffer.count); if n <= 0 { break }; data.append(buffer, count: n) }
            Self.bodies[key, default: []].append(String(decoding: data, as: UTF8.self))
        } else if let body = request.httpBody { Self.bodies[key, default: []].append(String(decoding: body, as: UTF8.self)) }
        let replies = Self.script[key] ?? []
        let reply = replies.isEmpty ? Reply.json(404, #"{"error":"NOT_SCRIPTED"}"#) : replies[min(Self.counts[key]! - 1, replies.count - 1)]
        Self.lock.unlock()
        guard case .json(let status, let body, let retryAfter) = reply else { return }
        var headers = ["Content-Type": "application/json"]
        if let retryAfter { headers["Retry-After"] = retryAfter }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
