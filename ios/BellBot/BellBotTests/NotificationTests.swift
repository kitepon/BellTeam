import XCTest
import Combine
@testable import BellBot

final class NotificationTests: XCTestCase {
    @MainActor
    func testNotificationChangesAnOpenConversationAndRefreshesRepeatedTarget() async throws {
        let defaults = UserDefaults.standard
        let previousURL = defaults.string(forKey: "bellbot.serverURL")
        let previousOpen = BellNotifications.shared.onOpen
        defer {
            if let previousURL { defaults.set(previousURL, forKey: "bellbot.serverURL") }
            else { defaults.removeObject(forKey: "bellbot.serverURL") }
            BellNotifications.shared.onOpen = previousOpen
        }
        defaults.set("https://bellteam.example", forKey: "bellbot.serverURL")
        let store = AppStore()
        store.phase = .ready
        store.chatPath = [.bot("bot-a")]
        store.selectedTab = 1
        let route = try XCTUnwrap(BellNotificationRoute(userInfo: ["bellteam": [
            "server": "https://bellteam.example", "kind": "reply", "botId": "bot-b",
        ]]))
        let first = expectation(description: "通知先のログを更新する")
        var subscription = store.$eventRevision.dropFirst().sink { _ in first.fulfill() }
        BellNotifications.shared.onOpen?(route)
        await fulfillment(of: [first], timeout: 2)
        subscription.cancel()
        XCTAssertEqual(store.chatPath, [.bot("bot-b")])
        XCTAssertEqual(store.selectedTab, 0)
        let revision = store.eventRevision
        let repeated = expectation(description: "同じ通知先でもログを更新する")
        subscription = store.$eventRevision.dropFirst().sink { _ in repeated.fulfill() }
        BellNotifications.shared.onOpen?(route)
        await fulfillment(of: [repeated], timeout: 2)
        subscription.cancel()
        XCTAssertEqual(store.eventRevision, revision + 1)
        XCTAssertEqual(store.chatPath, [.bot("bot-b")])
    }

    /// push-registration.machine.json: a token counts only while attached, a registered device stays registered through a later refused request, and sign-out ends it.
    @MainActor
    func testRegistrationFollowsTheServerAndSurvivesALaterRefusal() async throws {
        let defaults = UserDefaults.standard
        let previousToken = defaults.string(forKey: "bellbot.pushToken")
        defer { defaults.set(previousToken, forKey: "bellbot.pushToken") }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [PushServerProtocol.self]
        let api = BellAPI(baseURL: URL(string: "https://push.test.invalid")!, session: URLSession(configuration: configuration),
                          diagnostics: BellDiagnostics(onReport: { _, _, _, _ in }), cookieStorage: configuration.httpCookieStorage!)
        let notifications = BellNotifications()
        notifications.receivedToken(Data([1]))
        XCTAssertFalse(notifications.registered, "not attached yet")
        await notifications.activate(api: api)
        XCTAssertFalse(notifications.registering)
        XCTAssertNotNil(notifications.failure, "the server has no push setup")
        notifications.receivedToken(Data([2]))
        for _ in 0..<500 where !notifications.registered { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(notifications.registered)
        XCTAssertNil(notifications.failure)
        await notifications.activate(api: api)
        XCTAssertTrue(notifications.registered, "a refused request does not unregister the device")
        await notifications.detach()
        XCTAssertFalse(notifications.registered)
        XCTAssertNil(notifications.failure)
        notifications.receivedToken(Data([3]))
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertFalse(notifications.registered, "detached")
    }

    func testReplyOpensSenderConversation() throws {
        let route = try XCTUnwrap(BellNotificationRoute(userInfo: ["bellteam": [
            "server": "https://bellteam.example", "kind": "reply", "botId": "bot-a",
        ]]))
        XCTAssertEqual(route.target, .bot("bot-a"))
        XCTAssertNil(route.requestID)
        XCTAssertTrue(route.belongs(to: URL(string: "https://bellteam.example/")))
        XCTAssertFalse(route.belongs(to: URL(string: "https://other.example")))
    }

    func testSecretRequestOpensRoomAndInput() throws {
        let route = try XCTUnwrap(BellNotificationRoute(userInfo: ["bellteam": [
            "server": "https://bellteam.example", "kind": "secret_request", "botId": "bot-a",
            "roomId": "room-a", "requestId": "request-a",
        ]]))
        XCTAssertEqual(route.target, .room("room-a"))
        XCTAssertEqual(route.requestID, "request-a")
    }

    func testSenderFieldsDoNotChangeTheRoute() throws {
        let direct = try XCTUnwrap(BellNotificationRoute(userInfo: ["bellteam": [
            "server": "https://bellteam.example/", "kind": "reply", "botId": "bot-a",
            "roomId": NSNull(), "roomName": NSNull(),
            "sender": ["id": "bot-a", "name": "ユキ"],
        ]]))
        XCTAssertEqual(direct.target, .bot("bot-a"))
        XCTAssertNil(direct.requestID)
        let room = try XCTUnwrap(BellNotificationRoute(userInfo: ["bellteam": [
            "server": "https://bellteam.example", "kind": "secret_request", "botId": "bot-a",
            "roomId": "room-a", "roomName": NSNull(), "requestId": "request-a",
            "sender": ["id": "bot-a", "name": "ユキ"],
        ]]))
        XCTAssertEqual(room.target, .room("room-a"))
        XCTAssertEqual(room.requestID, "request-a")
    }

    func testOwnerQuestionOpensTheSenderConversation() throws {
        let route = try XCTUnwrap(BellNotificationRoute(userInfo: ["bellteam": [
            "server": "https://bellteam.example", "kind": "owner_question", "botId": "bot-a",
            "sender": ["id": "bot-a", "name": "ユキ"],
        ]]))
        XCTAssertEqual(route.target, .bot("bot-a"))
        XCTAssertNil(route.requestID)
    }

    func testUnrecognizedNotificationDoesNotNavigate() {
        XCTAssertNil(BellNotificationRoute(userInfo: [:]))
        XCTAssertNil(BellNotificationRoute(userInfo: ["bellteam": [
            "server": "https://bellteam.example", "kind": "unknown", "botId": "bot-a",
        ]]))
        XCTAssertNil(BellNotificationRoute(userInfo: ["bellteam": [
            "server": "http://bellteam.example", "kind": "reply", "botId": "bot-a",
        ]]))
    }
}

private final class PushServerProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "push.test.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let body = request.httpMethod == "GET" ? #"{"configured":false,"environments":[]}"# : #"{"registered":true}"#
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
