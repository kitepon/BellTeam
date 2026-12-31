import Combine
import XCTest
import WebKit
@testable import BellBot

@MainActor
final class ConversationDraftTests: XCTestCase {
    func testTypingDoesNotPublishApplicationWideChanges() {
        let previousOpen = BellNotifications.shared.onOpen
        defer { BellNotifications.shared.onOpen = previousOpen }
        let store = makeStore()
        var updates = 0
        let observation = store.objectWillChange.sink { updates += 1 }
        let text = "入力中に会話全体を更新しないことを確認します。"
        for length in 1...text.count {
            store.draft(for: .bot("typing-test")).text = String(text.prefix(length))
        }
        XCTAssertEqual(store.draft(for: .bot("typing-test")).text, text)
        XCTAssertEqual(updates, 0)
        withExtendedLifetime(observation) {}
    }

    func testDraftIsSharedOnlyByTheSameConversation() {
        let previousOpen = BellNotifications.shared.onOpen
        defer { BellNotifications.shared.onOpen = previousOpen }
        let store = makeStore()
        let first = store.draft(for: .bot("first"))
        let same = store.draft(for: .bot("first"))
        let other = store.draft(for: .room("first"))
        var updates = 0
        let observation = first.objectWillChange.sink { updates += 1 }

        same.text = "会話を切り替えても残す本文"

        XCTAssertTrue(first === same)
        XCTAssertEqual(first.text, same.text)
        XCTAssertEqual(other.text, "")
        XCTAssertEqual(updates, 1)
        XCTAssertTrue(first.hasText)
        first.text = " \n\t"
        XCTAssertFalse(first.hasText)
        withExtendedLifetime(observation) {}
    }

    func testAppendingTextPublishesOnlyWhenInputStateChanges() {
        let draft = ConversationDraft()
        var updates = 0
        let observation = draft.objectWillChange.sink { updates += 1 }

        draft.setTextFromInput(" ")
        XCTAssertEqual(updates, 1, "空欄表示を消す境目だけ通知する")
        for value in [" a", " ab", " abc", " abcd"] {
            draft.setTextFromInput(value)
        }
        XCTAssertEqual(updates, 2, "送信可能になった境目だけ追加通知する")
        XCTAssertTrue(draft.hasText)

        draft.setTextFromInput(" \n")
        XCTAssertFalse(draft.hasText)
        XCTAssertEqual(updates, 3, "末尾削除で送信可否が変わる時は通知する")
        withExtendedLifetime(observation) {}
    }

    func testSignOutClearsDraftsAlreadyHeldByInputViews() async {
        let previousOpen = BellNotifications.shared.onOpen
        defer { BellNotifications.shared.onOpen = previousOpen }
        let store = makeStore()
        let bot = store.draft(for: .bot("first"))
        let room = store.draft(for: .room("first"))
        bot.text = "Botの本文"
        room.text = "ルームの本文"

        await store.signOut()

        XCTAssertEqual(bot.text, "")
        XCTAssertEqual(room.text, "")
        XCTAssertEqual(store.draft(for: .bot("first")).text, "")
        XCTAssertFalse(bot === store.draft(for: .bot("first")))
    }
    func testSignOutClearsOnlyItsOwnCookieStores() async throws {
        let previousOpen = BellNotifications.shared.onOpen
        defer { BellNotifications.shared.onOpen = previousOpen }
        let signedOut = makeStore()
        let other = makeStore()
        let cookie = try XCTUnwrap(HTTPCookie(properties: [
            .domain: "auth-isolation.test.invalid", .path: "/", .name: "CF_Authorization", .value: "手元の試験値"
        ]))
        for store in [signedOut, other] {
            store.api.cookieStorage.setCookie(cookie)
            await withCheckedContinuation { continuation in
                store.webDataStore.httpCookieStore.setCookie(cookie) { continuation.resume() }
            }
        }

        await signedOut.signOut()

        XCTAssertTrue(signedOut.api.cookieStorage.cookies?.isEmpty ?? true)
        XCTAssertEqual(other.api.cookieStorage.cookies?.map(\.name), ["CF_Authorization"])
        let cleared = await withCheckedContinuation { continuation in
            signedOut.webDataStore.httpCookieStore.getAllCookies { continuation.resume(returning: $0) }
        }
        let kept = await withCheckedContinuation { continuation in
            other.webDataStore.httpCookieStore.getAllCookies { continuation.resume(returning: $0) }
        }
        XCTAssertTrue(cleared.isEmpty)
        XCTAssertEqual(kept.map(\.name), ["CF_Authorization"])
    }

    private func makeStore() -> AppStore {
        let configuration = URLSessionConfiguration.ephemeral
        let api = BellAPI(baseURL: nil, session: URLSession(configuration: configuration),
                          cookieStorage: configuration.httpCookieStorage!)
        return AppStore(api: api, webDataStore: .nonPersistent())
    }

}

extension ConversationDraftTests {
    func testPendingFileKeepsAnyFileAsItIsAndSendBodyCarriesIt() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("pending-file-\(UUID().uuidString).zip")
        try Data([0x50, 0x4b, 0x03, 0x04]).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        let file = try PendingFile(fileURL: url)
        XCTAssertEqual(file.name, url.lastPathComponent)
        XCTAssertEqual(file.mime, "application/zip")
        XCTAssertEqual(file.data, Data([0x50, 0x4b, 0x03, 0x04]))

        let draft = ConversationDraft()
        draft.files = [file]
        draft.clear()
        XCTAssertTrue(draft.files.isEmpty)

        let json = { (body: SendMessageBody) throws -> [String: Any] in
            try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        }
        XCTAssertNil(try json(SendMessageBody(message: "x", images: [], targets: nil))["files"])
        let sent = try json(SendMessageBody(message: "x", images: [], files: [FilePayload(name: file.name, mime: file.mime, data: file.data.base64EncodedString())], targets: nil))
        XCTAssertEqual((sent["files"] as? [[String: String]])?.first?["name"], file.name)
    }
}

final class CloneChatTests: XCTestCase {
    private let clones = [CloneRef(cloneId: "0123456789ab", number: 1)]

    func testTabDrivesQueryAndSendTarget() {
        XCTAssertEqual(CloneChat.query(nil), "")
        XCTAssertEqual(CloneChat.query("main"), "&seat=main")
        XCTAssertNil(CloneChat.sendCloneId(nil, clones: clones))
        XCTAssertNil(CloneChat.sendCloneId("main", clones: clones))
        XCTAssertEqual(CloneChat.sendCloneId("0123456789ab", clones: clones), "0123456789ab")
        XCTAssertNil(CloneChat.sendCloneId("0123456789ab", clones: []))
        XCTAssertNil(CloneChat.tab("0123456789ab", clones: []))
        XCTAssertEqual(CloneChat.tab("main", clones: []), "main")
    }

    func testBotReadsItsClones() throws {
        let json = #"{"id":"b","name":"n","displayName":"n","harness":"claude","model":"","reasoningEffort":"","fastMode":false,"color":"rose","profileText":"","personality":"","speechStyle":"","position":"","role":"","online":true,"clones":[{"cloneId":"0123456789ab","number":1}]}"#
        XCTAssertEqual(try JSONDecoder().decode(Bot.self, from: Data(json.utf8)).clones, clones)
    }

    func testRoomTargetsDropGoneClonesOnly() {
        let live = CloneChat.address("b", "0123456789ab"), gone = CloneChat.address("b", "ffffffffffff")
        XCTAssertEqual(CloneChat.targets(["a", live, gone], clones: ["b": clones]), ["a", live])
    }

    @MainActor func testCloneRowsAreNamedInTheAppsLanguage() throws {
        addTeardownBlock { @MainActor in AppLanguage.select(nil) }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let seat = #""from_seat":{"kind":"clone","clone_id":"0123456789ab","number":2}"#
        let author = #"{"id":"b","name":"ユキ（分身2）","clone":{"number":2}}"#
        let rows = try decoder.decode([TimelineMessage].self, from: Data("""
        [{"id":"1","kind":"interim","direction":"incoming","at":"2026-12-29T00:00:00Z","sender":{"id":"b","name":"ユキ（分身2）"},\(seat)},
         {"id":"2","kind":"peer","direction":"received","at":"2026-12-29T00:00:00Z","peer":"b","peerName":"ユキ（分身2）",\(seat)},
         {"id":"3","kind":"message","direction":"incoming","at":"2026-12-29T00:00:00Z","reply_to":{"id":"1","available":true,"sender":\(author)},
          "origin":{"kind":"forward","from":\(author),"content_start":0}},
         {"id":"4","kind":"message","direction":"incoming","at":"2026-12-29T00:00:00Z","sender":{"id":"gone","name":"ナギ（分身2）"},\(seat)}]
        """.utf8))
        AppLanguage.select("en")
        let named = rows.map { $0.namingClones { $0 == "b" ? "Yuki" : nil } }
        XCTAssertEqual(named[0].sender?.title, "Yuki (Clone 2)")
        XCTAssertEqual(named[1].peerName, "Yuki (Clone 2)")
        XCTAssertEqual(named[2].replyTo?.senderName, "Yuki (Clone 2)")
        XCTAssertEqual(named[2].origin?.fromName, "Yuki (Clone 2)")
        XCTAssertEqual(named[3].sender?.title, "ナギ（分身2）", "an unknown member keeps the server's name")
    }

    @MainActor func testServerFixedNamesAreNamedByTheApp() throws {
        addTeardownBlock { @MainActor in AppLanguage.select(nil) }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let rows = try decoder.decode([TimelineMessage].self, from: Data(#"""
        [{"id":"1","kind":"peer","direction":"received","at":"2026-12-29T00:00:00Z","peer":"scheduler","peerName":"自動実行","sender":{"id":"scheduler","name":"自動実行"}},
         {"id":"2","kind":"message","direction":"incoming","at":"2026-12-29T00:00:00Z","reply_to":{"id":"1","available":true,"sender":{"id":"user","name":"ユーザー"}},
          "origin":{"kind":"forward","from":{"id":"scheduler","name":"自動実行"},"content_start":0}}]
        """#.utf8))
        AppLanguage.select("en")
        let named = rows.map { $0.namingClones { $0 == "user" ? "Kuo" : nil } }
        XCTAssertEqual(named[0].peerName, "Automation")
        XCTAssertEqual(named[0].sender?.title, "Automation")
        XCTAssertEqual(named[1].replyTo?.senderName, "Kuo")
        XCTAssertEqual(named[1].origin?.fromName, "Automation")
        XCTAssertEqual(rows[1].namingClones { _ in nil }.replyTo?.senderName, "You")
    }

    func testRowsFromTheWire() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let rows = try decoder.decode([TimelineMessage].self, from: Data(#"""
        [{"id":"1","kind":"message","direction":"incoming","at":"2026-12-29T00:00:00Z","from_seat":{"kind":"clone","clone_id":"0123456789ab","number":1}},
         {"id":"2","kind":"message","direction":"outgoing","at":"2026-12-29T00:00:00Z","to_seat":{"kind":"clone","clone_id":"0123456789ab","number":2}},
         {"id":"3","kind":"peer","direction":"received","at":"2026-12-29T00:00:00Z","from_seat":{"kind":"clone","clone_id":"0123456789ab"}}]
        """#.utf8))
        XCTAssertEqual(rows.map(\.hasOwnClone), [true, true, false])
        XCTAssertEqual(rows[1].cloneRecipient, CloneRef(cloneId: "x", number: 2).label)
        let body = String(data: try JSONEncoder().encode(SendMessageBody(message: "m", images: [], targets: nil, cloneId: "0123456789ab")), encoding: .utf8)!
        XCTAssertTrue(body.contains(#""clone_id":"0123456789ab""#), body)
    }
}
