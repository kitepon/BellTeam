import Foundation
import XCTest
import WebKit
@testable import BellBot

final class BotSaveTests: XCTestCase {
    func testLateImageConfirmationCannotReleaseReplacementSelection() {
        let first = AvatarCropSelection(render: "first", source: "first-source",
                                        crop: AvatarCropRect(x: 0, y: 0, width: 1, height: 1))
        let replacement = AvatarCropSelection(render: "replacement", source: "replacement-source",
                                              crop: AvatarCropRect(x: 0.1, y: 0.1, width: 0.8, height: 0.8))
        var drafts = AvatarSelectionDrafts()
        drafts.select(first, for: .small)
        drafts.discard(.small)
        drafts.select(replacement, for: .small)
        XCTAssertFalse(drafts.finish(.confirmed, for: .small, matching: first),
                       "遅延した確認GETは新しい選択を解放しない")
        XCTAssertEqual(drafts.selection(for: .small), replacement)
        XCTAssertTrue(drafts.finish(.confirmed, for: .small, matching: replacement))
        XCTAssertNil(drafts.selection(for: .small))
    }

    func testImageSelectionsSurviveFailureAndOtherTargetUntilSuccessOrDiscard() {
        let small = AvatarCropSelection(render: "small", source: "small-source",
                                        crop: AvatarCropRect(x: 0, y: 0, width: 1, height: 1))
        let large = AvatarCropSelection(render: "large", source: "large-source",
                                        crop: AvatarCropRect(x: 0.1, y: 0.1, width: 0.8, height: 0.8))
        var drafts = AvatarSelectionDrafts()
        drafts.select(small, for: .small)
        drafts.finish(nil, for: .small, matching: small)
        XCTAssertEqual(drafts.selection(for: .small), small, "通常の保存失敗で選択を残す")
        drafts.finish(.different, for: .small, matching: small)
        XCTAssertEqual(drafts.selection(for: .small), small, "保存内容が異なる時も選択を残す")
        drafts.select(large, for: .large)
        drafts.finish(.unconfirmed(URLError(.timedOut)), for: .large, matching: large)
        XCTAssertEqual(drafts.selection(for: .small), small, "別画像を開いても先の選択を残す")
        XCTAssertEqual(drafts.selection(for: .large), large)
        drafts.discard(.large)
        XCTAssertEqual(drafts.selection(for: .small), small, "別画像の選択破棄は先の選択に触れない")
        drafts.select(large, for: .large)
        drafts.finish(.confirmed, for: .large, matching: large)
        XCTAssertNil(drafts.selection(for: .large))
        XCTAssertEqual(drafts.selection(for: .small), small)
        drafts.discard(.small)
        XCTAssertTrue(drafts.isEmpty)
    }

    func testImageOnlyRequestSendsExactlyTheSelectedTriplet() throws {
        let selected = AvatarCropSelection(render: "data:image/jpeg;base64,YQ==",
            source: "data:image/jpeg;base64,YWJj", crop: AvatarCropRect(x: 0, y: 0, width: 1, height: 1))
        for (variant, expected) in [
            (AvatarCropVariant.small, Set(["avatar", "avatarSource", "avatarCrop"])),
            (.large, Set(["avatarLarge", "avatarLargeSource", "avatarLargeCrop"]))
        ] {
            let settings = oldSettings.withAvatarSelection(selected, variant: variant)
            let request = BotSettingsRequest(settings: settings, originalFastMode: false,
                                             imageOnlyVariant: variant)
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(request)) as? [String: Any])
            XCTAssertEqual(Set(body.keys), expected)
        }
    }

    func testSmallImageLostResponseConfirmsOnlySmallTriplet() async throws {
        var current = oldSettings
        current.avatar = "data:image/jpeg;base64,b2xk"
        current.avatarLarge = "data:image/jpeg;base64,bGFyZ2U="
        current.avatarLargeSource = "data:image/jpeg;base64,bGFyZ2Utc291cmNl"
        current.avatarLargeCrop = AvatarCropRect(x: 0, y: 0, width: 1, height: 1)
        let fixture = SaveFixture(saved: current, applyBeforeFailure: true)
        let selected = AvatarCropSelection(render: "data:image/jpeg;base64,bmV3",
            source: "data:image/jpeg;base64,bmV3LXNvdXJjZQ==",
            crop: AvatarCropRect(x: 0.1, y: 0.1, width: 0.8, height: 0.8))
        let result = try await makeAPI(fixture).saveBotAvatarSelection(
            id: "member", current: current, variant: .small, selection: selected)
        guard case .confirmed = result else { return XCTFail("応答を失っても小画像の保存内容を確認する") }
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
        XCTAssertEqual(fixture.saved.avatar, selected.render)
        XCTAssertEqual(fixture.saved.avatarSource, selected.source)
        XCTAssertEqual(fixture.saved.avatarCrop, selected.crop)
        XCTAssertEqual(fixture.saved.avatarLarge, current.avatarLarge)
        XCTAssertEqual(fixture.saved.avatarLargeSource, current.avatarLargeSource)
        XCTAssertEqual(fixture.saved.avatarLargeCrop, current.avatarLargeCrop)
    }

    func testLargeImageLostResponseConfirmsOnlyLargeTriplet() async throws {
        var current = oldSettings
        current.avatar = "data:image/jpeg;base64,c21hbGw="
        current.avatarSource = "data:image/jpeg;base64,c21hbGwtc291cmNl"
        current.avatarCrop = AvatarCropRect(x: 0, y: 0, width: 1, height: 1)
        let fixture = SaveFixture(saved: current, applyBeforeFailure: true)
        let selected = AvatarCropSelection(render: "data:image/jpeg;base64,bGFyZ2U=",
            source: "data:image/jpeg;base64,bGFyZ2Utc291cmNl",
            crop: AvatarCropRect(x: 0.2, y: 0.2, width: 0.6, height: 0.6))
        let result = try await makeAPI(fixture).saveBotAvatarSelection(
            id: "member", current: current, variant: .large, selection: selected)
        guard case .confirmed = result else { return XCTFail("応答を失っても大画像の保存内容を確認する") }
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
        XCTAssertEqual(fixture.saved.avatarLarge, selected.render)
        XCTAssertEqual(fixture.saved.avatarLargeSource, selected.source)
        XCTAssertEqual(fixture.saved.avatarLargeCrop, selected.crop)
        XCTAssertEqual(fixture.saved.avatar, current.avatar)
        XCTAssertEqual(fixture.saved.avatarSource, current.avatarSource)
        XCTAssertEqual(fixture.saved.avatarCrop, current.avatarCrop)
    }

    func testLostResponseAfterSavingIsConfirmedWithoutResendingPATCH() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true)
        let api = makeAPI(fixture)
        let result = try await api.saveBotSettings(id: "member", settings: newSettings, originalFastMode: false)
        guard case .confirmed = result else { return XCTFail("応答を失っても保存内容を読み直して確認する") }
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
        XCTAssertEqual(fixture.saved, newSettings.normalized)
    }

    func testFailureBeforeSavingReportsDifferentWithoutResendingPATCH() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: false)
        let api = makeAPI(fixture)
        let input = newSettings
        let result = try await api.saveBotSettings(id: "member", settings: input, originalFastMode: false)
        guard case .different = result else { return XCTFail("現在の保存内容が入力と違うと示す") }
        XCTAssertEqual(fixture.saved, oldSettings)
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
    }

    func testUnavailableReadLeavesResultUnconfirmedWithoutResendingPATCH() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true, readError: .notConnectedToInternet)
        let result = try await makeAPI(fixture).saveBotSettings(id: "member", settings: newSettings, originalFastMode: false)
        guard case .unconfirmed(let error) = result else { return XCTFail("読み直しも失敗した時は未確認と示す") }
        XCTAssertEqual((error as? URLError)?.code, .notConnectedToInternet)
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
    }

    func testMissingBotReadLeavesDecodingPathUnconfirmedWithoutResendingPATCH() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true, readData: Data("{}".utf8))
        let result = try await makeAPI(fixture).saveBotSettings(id: "member", settings: newSettings, originalFastMode: false)
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
        guard case .unconfirmed(let error) = result,
              let decodingError = error as? DecodingError,
              case .keyNotFound(let key, let context) = decodingError else {
            return XCTFail("bot欠落は元の復号エラーを保持して未確認と示す")
        }
        XCTAssertEqual(key.stringValue, "bot")
        XCTAssertEqual(context.codingPath.map(\.stringValue), [])
    }

    func testInvalidBotTypeReadLeavesDecodingPathUnconfirmedWithoutResendingPATCH() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true,
                                  readData: Data(#"{"bot":42}"#.utf8))
        let result = try await makeAPI(fixture).saveBotSettings(id: "member", settings: newSettings, originalFastMode: false)
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
        guard case .unconfirmed(let error) = result,
              let decodingError = error as? DecodingError,
              case .typeMismatch(_, let context) = decodingError else {
            return XCTFail("botの型不正は元の復号エラーを保持して未確認と示す")
        }
        XCTAssertEqual(context.codingPath.map(\.stringValue), ["bot"])
    }

    func testTransportFailureWaitsForHandledOutcome() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: false)
        var reports = 0
        let diagnostics = BellDiagnostics { _, _, _, log in
            XCTAssertTrue(log.contains("http_method=PATCH"))
            reports += 1
        }
        let api = makeAPI(fixture, diagnostics: diagnostics)
        do {
            let _: APIAcknowledgement = try await api.patch("/api/bots/member", body: newSettings)
            XCTFail("応答喪失を再現する")
        } catch { XCTAssertEqual((error as? URLError)?.code, .networkConnectionLost) }
        XCTAssertEqual(reports, 0, "操作結果を扱う前に、輸送層だけでは修理要求を登録しない")
    }

    func testProtectedDecodeFailureWaitsForHandledOutcome() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: false)
        var count = 0
        let diagnostics = BellDiagnostics { _, _, _, log in
            XCTAssertTrue(log.contains("http_method=POST"))
            count += 1
        }
        let api = makeAPI(fixture, diagnostics: diagnostics)
        do {
            _ = try await api.finishSecretRequest(id: "request", submission: nil)
            XCTFail("保存の応答を秘密入力の応答としては読めない")
        } catch { XCTAssertTrue(error is DecodingError) }
        XCTAssertEqual(count, 0, "秘密入力の処理結果は、画面で扱ってから報告する")
    }

    func testConfirmedSaveIsReferenceWithEvidenceAndNoRepeatedWrite() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true)
        var logs: [String] = []
        let diagnostics = BellDiagnostics { _, _, _, log in logs.append(log) }
        let result = try await makeAPI(fixture, diagnostics: diagnostics).saveBotSettings(id: "member", settings: newSettings, originalFastMode: false)
        guard case .confirmed = result else { return XCTFail("応答を失っても、保存した内容を読み戻して確認する") }
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
        let log = try XCTUnwrap(logs.first)
        XCTAssertEqual(logs.count, 1)
        XCTAssertTrue(log.contains("severity=info"))
        XCTAssertTrue(log.contains("user_impact=none"))
        XCTAssertTrue(log.contains("app_handling=saved_content_confirmed_by_read"))
        XCTAssertTrue(log.contains("recovery=recovered"))
        XCTAssertFalse(log.contains(newSettings.profileText))
    }

    func testPatchUsesItsOwnSessionAndReadsUseTheShared() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true)
        SaveProtocol.fixture = fixture
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SaveProtocol.self]
        let discarded = expectation(description: "only the write session is discarded")
        let recorder = InvalidationRecorder(discarded)
        let session = URLSession(configuration: configuration, delegate: recorder, delegateQueue: nil)
        addTeardownBlock { session.invalidateAndCancel(); SaveProtocol.fixture = nil }
        let api = BellAPI(baseURL: URL(string: "https://save.test.invalid")!, session: session,
                          diagnostics: BellDiagnostics(onReport: { _, _, _, _ in }),
                          cookieStorage: configuration.httpCookieStorage!)
        _ = try await api.saveBotSettings(id: "member", settings: newSettings, originalFastMode: false)
        await fulfillment(of: [discarded], timeout: 3)
        XCTAssertEqual(recorder.sessions.count, 1)
        XCTAssertFalse(recorder.sessions.contains { $0 === session })
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
    }

    func testPostPutAndDeleteEachUseTheirOwnSession() async throws {
        let writes: [(String, (BellAPI) async throws -> Void)] = [
            ("POST", { let _: [String: String] = try await $0.post("/api/x", body: [String: String]()) }),
            ("PUT", { let _: [String: String] = try await $0.put("/api/x", body: [String: String]()) }),
            ("DELETE", { try await $0.delete("/api/x") })
        ]
        for (method, write) in writes {
            let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true, readData: Data("{}".utf8))
            SaveProtocol.fixture = fixture
            let configuration = URLSessionConfiguration.ephemeral
            configuration.protocolClasses = [SaveProtocol.self]
            let discarded = expectation(description: "the \(method) session is discarded")
            let recorder = InvalidationRecorder(discarded)
            let session = URLSession(configuration: configuration, delegate: recorder, delegateQueue: nil)
            addTeardownBlock { session.invalidateAndCancel(); SaveProtocol.fixture = nil }
            let api = BellAPI(baseURL: URL(string: "https://save.test.invalid")!, session: session,
                              diagnostics: BellDiagnostics(onReport: { _, _, _, _ in }),
                              cookieStorage: configuration.httpCookieStorage!)
            try await write(api)
            await fulfillment(of: [discarded], timeout: 3)
            XCTAssertFalse(recorder.sessions.contains { $0 === session })
            XCTAssertEqual(fixture.methods, [method])
        }
    }

    func testTimedOutWriteAlsoChecksTheSavedContent() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true, writeError: .timedOut)
        let result = try await makeAPI(fixture).saveBotSettings(id: "member", settings: newSettings, originalFastMode: false)
        guard case .confirmed = result else { return XCTFail("時間切れでも保存内容を確認する") }
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
    }

    func testTextSavePreservesAnAvatarChangedOnAnotherDevice() async throws {
        var remote = oldSettings
        remote.avatar = "data:image/jpeg;base64,YQ=="
        remote.avatarSource = "data:image/jpeg;base64,YWJj"
        remote.avatarCrop = AvatarCropRect(x: 0.1, y: 0.1, width: 0.8, height: 0.8)
        let fixture = SaveFixture(saved: remote, applyBeforeFailure: true)
        let result = try await makeAPI(fixture).saveBotSettings(
            id: "member", settings: newSettings, originalFastMode: false)
        guard case .confirmed = result else { return XCTFail("画像を変えない保存は別端末の画像を保持する") }
        XCTAssertEqual(fixture.saved.avatar, remote.avatar)
        XCTAssertEqual(fixture.saved.avatarSource, remote.avatarSource)
        XCTAssertEqual(fixture.saved.avatarCrop, remote.avatarCrop)
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
    }

    func testExplicitConfirmationAfterReconnectDoesNotWriteAgain() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true, readError: .notConnectedToInternet)
        let api = makeAPI(fixture)
        _ = try await api.saveBotSettings(id: "member", settings: newSettings, originalFastMode: false)
        fixture.readError = nil
        let result = try await api.confirmBotSettings(id: "member", settings: newSettings)
        guard case .confirmed = result else { return XCTFail("回線復帰後は読み取りだけで確認する") }
        XCTAssertEqual(fixture.methods, ["PATCH", "GET", "GET"])
    }

    func testAuthenticationFailureDuringConfirmationStillRequiresLogin() async throws {
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: true, readStatus: 401)
        do {
            _ = try await makeAPI(fixture).saveBotSettings(id: "member", settings: newSettings, originalFastMode: false)
            XCTFail("認証エラーは再認証の処理へ返す")
        } catch { XCTAssertTrue(BellAPIError.isAuthenticationError(error)) }
        XCTAssertEqual(fixture.methods, ["PATCH", "GET"])
    }

    func testProfileBodySendsPositionOnlyForOldServers() throws {
        let body = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            BotSettingsRequest(settings: newSettings, originalFastMode: false))) as! [String: Any]
        XCTAssertEqual(body["position"] as? String, newSettings.position)
        XCTAssertNil(body["assignment"], "job-title前のサーバーは未知のキーを拒否する")
        XCTAssertNil(body["jobTitleId"])
    }

    func testCreatedBotResponseReadsTheNewId() throws {
        let created = try JSONDecoder().decode(CreatedBotResponse.self, from: Data(#"{"bot":{"id":"bot-new","name":"x"}}"#.utf8))
        XCTAssertEqual(created.bot.id, "bot-new")
    }

    func testFastModeIsSentOnlyWhenChanged() throws {
        let unchanged = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            BotSettingsRequest(settings: newSettings, originalFastMode: false))) as! [String: Any]
        XCTAssertNil(unchanged["fastMode"])

        let enabled = BotSettings(name: newSettings.name, profileText: newSettings.profileText,
                                  personality: newSettings.personality, speechStyle: newSettings.speechStyle,
                                  position: newSettings.position, role: newSettings.role, avatar: newSettings.avatar,
                                  color: newSettings.color, harness: newSettings.harness, model: newSettings.model,
                                  reasoningEffort: newSettings.reasoningEffort, fastMode: true)
        let changed = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            BotSettingsRequest(settings: enabled, originalFastMode: false))) as! [String: Any]
        XCTAssertEqual(changed["fastMode"] as? Bool, true)
        let turnedOff = try JSONSerialization.jsonObject(with: JSONEncoder().encode(
            BotSettingsRequest(settings: newSettings, originalFastMode: true))) as! [String: Any]
        XCTAssertEqual(turnedOff["fastMode"] as? Bool, false)
    }

    func testConfigurationLockedIsSentOnlyWhenChangedAndSkippedWhenAbsent() throws {
        func body(_ locked: Bool?, original: Bool?) throws -> [String: Any] {
            var settings = newSettings
            settings.configurationLocked = locked
            return try JSONSerialization.jsonObject(with: JSONEncoder().encode(
                BotSettingsRequest(settings: settings, originalFastMode: false,
                                   originalConfigurationLocked: original))) as! [String: Any]
        }
        XCTAssertNil(try body(nil, original: nil)["configurationLocked"])
        XCTAssertNil(try body(false, original: false)["configurationLocked"])
        XCTAssertEqual(try body(true, original: false)["configurationLocked"] as? Bool, true)
        XCTAssertEqual(try body(false, original: true)["configurationLocked"] as? Bool, false)
    }

    func testUnsentConfigurationLockedComparesAsServerValueWhenConfirming() {
        var server = newSettings
        server.configurationLocked = true
        XCTAssertEqual(newSettings.normalized.withBinding(from: server), server.normalized.withBinding(from: server))
    }

    func testConfirmationAcceptsServerDerivedWorkspaceForTheSelectedTerminal() {
        var expected = newSettings
        expected.terminalId = "owner-mac"
        var saved = expected
        saved.projectRoot = "/Users/kite/BellTeam/bots/rapi"
        XCTAssertEqual(expected.withBinding(from: saved), saved)
        saved.terminalId = "other"
        XCTAssertNotEqual(expected.withBinding(from: saved), saved)
    }

    @MainActor
    func testEditorInputSurvivesReauthenticationAndExplicitSignOutClearsIt() async {
        let previousOpen = BellNotifications.shared.onOpen
        defer { BellNotifications.shared.onOpen = previousOpen }
        let fixture = SaveFixture(saved: oldSettings, applyBeforeFailure: false)
        let store = AppStore(api: makeAPI(fixture), webDataStore: .nonPersistent())
        store.authMode = "cloudflare"
        var updates = 0
        let observation = store.objectWillChange.sink { updates += 1 }
        store.botEditorDrafts["member"] = BotEditorDraft(settings: newSettings,
            smallAvatarChanged: false, largeAvatarChanged: false, appearanceLoaded: true)
        let selection = AvatarCropSelection(render: "selected", source: "source",
                                            crop: AvatarCropRect(x: 0, y: 0, width: 1, height: 1))
        var imageDrafts = AvatarSelectionDrafts()
        imageDrafts.select(selection, for: .small)
        store.profileImageDrafts["member"] = imageDrafts
        XCTAssertEqual(updates, 0)
        store.requireLogin(for: BellAPIError.unauthorized)
        XCTAssertEqual(store.botEditorDrafts["member"]?.settings, newSettings)
        XCTAssertEqual(store.profileImageDrafts["member"]?.selection(for: .small), selection)
        await store.signOut()
        XCTAssertTrue(store.botEditorDrafts.isEmpty)
        XCTAssertTrue(store.profileImageDrafts.isEmpty)
        withExtendedLifetime(observation) {}
    }

    private var oldSettings: BotSettings {
        BotSettings(name: "試験メンバー", profileText: "以前の内容", personality: "", speechStyle: "",
                    position: "", role: "", avatar: "", color: "violet", harness: "codex", model: "", reasoningEffort: "", fastMode: false)
    }

    private var newSettings: BotSettings {
        BotSettings(name: " 試験メンバー ", profileText: "入力は残す", personality: "", speechStyle: "",
                    position: "", role: "", avatar: "", color: "violet", harness: "codex", model: "", reasoningEffort: "", fastMode: false)
    }

    private func makeAPI(_ fixture: SaveFixture, diagnostics: BellDiagnostics = BellDiagnostics(onReport: { _, _, _, _ in })) -> BellAPI {
        SaveProtocol.fixture = fixture
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [SaveProtocol.self]
        let session = URLSession(configuration: configuration)
        addTeardownBlock { session.invalidateAndCancel(); SaveProtocol.fixture = nil }
        return BellAPI(baseURL: URL(string: "https://save.test.invalid")!, session: session,
                       diagnostics: diagnostics, cookieStorage: configuration.httpCookieStorage!)
    }
}

private final class InvalidationRecorder: NSObject, URLSessionDelegate {
    private(set) var sessions: [URLSession] = []
    private let discarded: XCTestExpectation
    init(_ discarded: XCTestExpectation) { self.discarded = discarded }
    func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
        sessions.append(session)
        if sessions.count == 1 { discarded.fulfill() }
    }
}

private final class SaveFixture {
    var saved: BotSettings
    let applyBeforeFailure: Bool
    var readError: URLError.Code?
    let writeError: URLError.Code
    let readStatus: Int
    let readData: Data?
    var methods: [String] = []

    init(saved: BotSettings, applyBeforeFailure: Bool, readError: URLError.Code? = nil,
         writeError: URLError.Code = .networkConnectionLost, readStatus: Int = 200, readData: Data? = nil) {
        self.saved = saved
        self.applyBeforeFailure = applyBeforeFailure
        self.readError = readError
        self.writeError = writeError
        self.readStatus = readStatus
        self.readData = readData
    }
}

private final class SaveProtocol: URLProtocol {
    static var fixture: SaveFixture?
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "save.test.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let fixture = Self.fixture!
        fixture.methods.append(request.httpMethod!)
        if request.httpMethod == "PATCH" {
            if fixture.applyBeforeFailure {
                do {
                    var merged = try JSONSerialization.jsonObject(with: JSONEncoder().encode(fixture.saved)) as! [String: Any]
                    let changes = try JSONSerialization.jsonObject(with: body()) as! [String: Any]
                    merged.merge(changes) { _, new in new }
                    fixture.saved = try JSONDecoder().decode(BotSettings.self,
                                                              from: JSONSerialization.data(withJSONObject: merged))
                }
                catch { client?.urlProtocol(self, didFailWithError: error); return }
            }
            client?.urlProtocol(self, didFailWithError: URLError(fixture.writeError))
        } else if let error = fixture.readError {
            client?.urlProtocol(self, didFailWithError: URLError(error))
        } else {
            let data = fixture.readData ?? (try! JSONEncoder().encode(["bot": fixture.saved]))
            let response = HTTPURLResponse(url: request.url!, statusCode: fixture.readStatus, httpVersion: "HTTP/1.1",
                                           headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        }
    }
    override func stopLoading() {}

    private func body() throws -> Data {
        if let data = request.httpBody { return data }
        let stream = try XCTUnwrap(request.httpBodyStream)
        stream.open()
        defer { stream.close() }
        var data = Data()
        var bytes = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = stream.read(&bytes, maxLength: bytes.count)
            if count < 0 { throw stream.streamError! }
            if count == 0 { return data }
            data.append(contentsOf: bytes.prefix(count))
        }
    }
}

final class FastModeTests: XCTestCase {
    func testDefaultModelAndListedModelUseTheirFastCapability() {
        let catalog = HarnessModels(efforts: [], models: [
            ModelChoice(id: "normal", efforts: [], fast: false),
            ModelChoice(id: "fast", efforts: [], fast: true),
        ], error: nil, defaultModel: "normal", fastUnavailable: nil)

        XCTAssertNotNil(catalog.fastModeUnavailableReason(model: ""))
        XCTAssertNotNil(catalog.fastModeUnavailableReason(model: "normal"))
        XCTAssertNotNil(catalog.fastModeUnavailableReason(model: " normal "))
        XCTAssertNil(catalog.fastModeUnavailableReason(model: "fast"))
        XCTAssertNil(catalog.fastModeUnavailableReason(model: "custom-model"),
                     "一覧外のIDはサーバーとAitermへ判定を任せる")
    }

    func testAccountUnavailableReasonIsShown() {
        let catalog = HarnessModels(efforts: [], models: [ModelChoice(id: "fast", efforts: [], fast: true)],
                                    error: nil, defaultModel: "fast",
                                    fastUnavailable: ModelCatalogFailure(code: "ACCOUNT", message: "別払いが無効です。"))
        XCTAssertEqual(catalog.fastModeUnavailableReason(model: "fast"), "別払いが無効です。")
    }

    func testMissingDefaultModelCannotBeEnabled() {
        let catalog = HarnessModels(efforts: [], models: [ModelChoice(id: "fast", efforts: [], fast: true)],
                                    error: nil, defaultModel: "not-listed", fastUnavailable: nil)
        XCTAssertNotNil(catalog.fastModeUnavailableReason(model: ""))
    }
}

@MainActor
final class AvatarRefreshNoticeTests: XCTestCase {
    private struct ReadFailure: LocalizedError { var errorDescription: String? { "BellTeam: MEMBERS_NOT_ACCEPTED" } }

    private func bot(small: String?, large: String?) throws -> Bot {
        var value = try JSONDecoder().decode(Bot.self, from: Data("""
        {"id":"bot-one","name":"n","displayName":"d","harness":"h","model":"m","reasoningEffort":"e","fastMode":false,
         "color":"c","profileText":"","personality":"","speechStyle":"","position":"","role":"","avatar":"","online":true}
        """.utf8))
        value.avatarVersion = small
        value.avatarLargeVersion = large
        return value
    }

    func testRefreshFailureAfterListAlreadyShowsSavedVersionIsNotAnError() throws {
        let images = BotProfileImageState()
        let displayed = images.noteRefreshFailure(ReadFailure(), variant: .large, versionBeforeSave: "large-v1",
                                                  current: try bot(small: "small-v1", large: "large-v2"), success: "画像を保存しました。")
        XCTAssertTrue(displayed)
        XCTAssertNil(images.imageSaveErrors[.large])
        XCTAssertEqual(images.imageSaveMessage, "画像を保存しました。")
        images.avatarVersionChanged(.large)
        XCTAssertNil(images.imageSaveErrors[.large])
    }

    func testRefreshFailureClearsWhenTheListLaterShowsTheSavedVersion() throws {
        let images = BotProfileImageState()
        let displayed = images.noteRefreshFailure(ReadFailure(), variant: .large, versionBeforeSave: "large-v1",
                                                  current: try bot(small: "small-v1", large: "large-v1"), success: "画像を保存しました。")
        XCTAssertFalse(displayed)
        XCTAssertEqual(images.imageSaveErrors[.large], "画像を保存しましたが、表示を更新できませんでした。\nBellTeam: MEMBERS_NOT_ACCEPTED")
        images.avatarVersionChanged(.small)
        XCTAssertNotNil(images.imageSaveErrors[.large], "別variantの版変化では消さない")
        images.avatarVersionChanged(.large)
        XCTAssertNil(images.imageSaveErrors[.large])
        XCTAssertEqual(images.imageSaveMessage, "画像を保存しました。")
        XCTAssertTrue(images.refreshFailedVariants.isEmpty)
    }
}
