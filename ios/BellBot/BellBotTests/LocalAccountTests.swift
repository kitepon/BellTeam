import AuthenticationServices
import LoginBilling
import os
import XCTest
@testable import BellBot

/// a540: the local form's words and the rules the app hands the library (contract 1.36 s10). The wire itself is the library's (its own tests and vectors).
@MainActor
final class LocalAccountTests: XCTestCase {
    func testWordsNameTheWayOutNotTheCode() {
        let unreachable = LocalAccount.words(LoginBillingError(code: "unreachable_same_wifi"))
        XCTAssertEqual(unreachable, (LocalAccount.localWords("unreachable_same_wifi") ?? "") + "\n" + JoinCodeWords.ownHint)
        XCTAssertNotNil(LocalAccount.localWords("unreachable_same_wifi"))
        XCTAssertNil(LocalAccount.localWords("zzz"))
        XCTAssertNotEqual(LocalAccount.words(LoginBillingError(code: "local_network_denied")), LocalAccount.words(LoginBillingError(code: "zzz")))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "other_account")).contains("同じアカウント"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "request_expired")).contains("新しいQR"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "request_invalid")).contains("最新版に更新"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "signin_required")).contains("サインイン"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "signin_failed")).contains("サインインできませんでした"))
        XCTAssertEqual(LocalAccount.words(LoginBillingError(code: "zzz")), String(localized: "処理できませんでした。"))
    }

    func testDeviceRoleBaseFollowsTheConfiguredBody() throws {
        let account = LocalAccount(productId: "p")
        let paid = LocalAccount.Paid(productId: "p", until: nil, store: "apple")
        account.setPaid(paid)

        let lan = try account.makeRegisteredDeviceRecovery(
            for: XCTUnwrap(URL(string: "http://192.168.0.23:18891/")), cookieStorage: .shared
        )
        let remote = try account.makeRegisteredDeviceRecovery(
            for: XCTUnwrap(URL(string: "https://bell.example:8443/")), cookieStorage: .shared
        )
        XCTAssertEqual(lan.base.absoluteString, "http://192.168.0.23:18891/api/device-roles")
        XCTAssertEqual(remote.base.absoluteString, "https://bell.example:8443/api/device-roles")
        XCTAssertEqual(account.paid, paid)
    }

    func testRoleLookupAllowsEnrollmentWithoutADeviceKey() async throws {
        let base = try XCTUnwrap(URL(string: "https://bell.test.invalid/api/device-roles"))
        let keys = DeviceKeys(store: InMemoryPassStore())
        let client = try KeyholeClient(origin: base, appId: "dev.kitepon.bellbot", keys: keys)

        do {
            _ = try await client.me()
            XCTFail("An empty key store cannot sign keys/me.")
        } catch let error as LoginBillingError {
            XCTAssertEqual(error.code, "not_signed_in")
        }

        let account = LocalAccount(productId: "p", passStore: InMemoryPassStore())
        let form = LocalForm(rules: account.rules, anchor: { ASPresentationAnchor() }, store: InMemoryPassStore())
        let recovery = RegisteredDeviceRecovery(base: base, form: form, client: client, keys: keys)
        let role = try await account.currentRole(recovery)
        XCTAssertNil(role)
    }

    func testParentReplyRequiresALiveRoleBeforePaidUse() async throws {
        for host in ["active", "offline", "expired"] {
            let (recovery, _, session) = try await roleEnrollmentFixture(host: "\(host).bell.test.invalid")
            defer { session.invalidateAndCancel() }
            let api = BellAPI(baseURL: URL(string: "https://\(host).bell.test.invalid"))
            let account = LocalAccount(productId: "p", passStore: InMemoryPassStore())
            let billing = BillingStore(api: api, account: account)
            account.setPaid(.init(productId: "p", until: nil, store: "apple", fromParent: true), recovery: recovery)
            try await billing.requirePaidAccess(initialGuide: true)
            do {
                try await billing.requirePaidAccess()
                XCTAssertEqual(host, "active")
            } catch {
                XCTAssertNotEqual(host, "active")
                if host == "offline" { XCTAssertEqual((error as? LoginBillingError)?.code, "request_failed") }
            }
            XCTAssertEqual(billing.requiresPurchase, host == "expired")
            XCTAssertEqual(api.baseURL?.host, "\(host).bell.test.invalid")
        }
    }

    func testRemovedRoleKeepsAnIndependentPurchase() async throws {
        let (recovery, _, session) = try await roleEnrollmentFixture(host: "expired.bell.test.invalid")
        defer { session.invalidateAndCancel() }
        let account = LocalAccount(productId: "p", passStore: InMemoryPassStore())
        account.setPaid(.init(productId: "p", until: nil, store: "apple"), recovery: recovery)
        let role = try await account.currentRole(recovery)
        XCTAssertNil(role)
        let billing = BillingStore(api: BellAPI(baseURL: URL(string: "https://expired.bell.test.invalid")), account: account)
        try await billing.requirePaidAccess()
        XCTAssertFalse(billing.requiresPurchase)
    }

    func testAParentApprovedDeviceRefusedByTheServerIsMarkedRemoved() async throws {
        defer { UserDefaults.standard.removeObject(forKey: LocalAccount.removedKey) }
        for fromParent in [true, false] {
            UserDefaults.standard.removeObject(forKey: LocalAccount.removedKey)
            let (recovery, _, session) = try await roleEnrollmentFixture(host: "expired.bell.test.invalid")
            defer { session.invalidateAndCancel() }
            let account = LocalAccount(productId: "p", passStore: InMemoryPassStore())
            account.setPaid(.init(productId: "p", until: nil, store: "apple", fromParent: fromParent), recovery: recovery)
            _ = try await account.currentRole(recovery)
            XCTAssertEqual(account.removedByParent, fromParent)
        }
    }

    /// Contract 1.73 (11.2): a parent starts with an unbound key and no sign-in; the first sign-in binds that same key in place, with no leave.
    func testTheFirstSignInBindsTheUnboundKeyInPlace() async throws {
        let keys = DeviceKeys(store: InMemoryPassStore())
        let unbound = try keys.ensureUnboundKey()
        XCTAssertEqual(try keys.ensureUnboundKey(), unbound)
        let bound = try await keys.use(provider: "apple", subject: "parent", leave: { XCTFail("an unbound key binds with no leave") })
        XCTAssertEqual(bound, unbound)
        XCTAssertEqual(try keys.ensureUnboundKey(), unbound)
    }

    /// 1.75 (Cecil Pass 2): the hand-over QR is read by the parent this device replaces, so its words differ from a child's.
    func testHandOverQRGuidanceNamesTheCurrentParent() {
        XCTAssertNotEqual(LocalAccount.handOverQRGuidance, LocalAccount.qrGuidance)
        XCTAssertTrue(LocalAccount.handOverQRGuidance.contains("今の親端末"))
    }

    /// 1.75 (Cecil F2): the approving old parent is told it steps down when the QR asks for the parent role.
    func testTheApprovalSheetNamesTheHandOver() {
        XCTAssertNotEqual(LocalApprovalSheet.title(.parent), LocalApprovalSheet.title(.child))
        XCTAssertTrue(LocalApprovalSheet.message(.parent).contains("親ではなくなります"))
        XCTAssertEqual(LocalApprovalSheet.message(.child), LocalApprovalSheet.message(nil))
        XCTAssertEqual(LocalApprovalSheet.title(.child), LocalApprovalSheet.title(nil))
    }

    func testRoleEnrollmentRetainsAnAddForRetry() async throws {
        let (recovery, add, session) = try await roleEnrollmentFixture()
        defer { session.invalidateAndCancel() }
        do {
            _ = try await recovery.finishEnrollment(add)
            XCTFail("The fixture rejects the first request.")
        } catch let error as LoginBillingError {
            XCTAssertEqual(error.code, "temporarily_unavailable")
        }
        XCTAssertEqual(recovery.pendingAdd, add)
    }

    func testExpiredAddCanBeDiscardedAfterConfirmingNoRegistration() async throws {
        let (recovery, add, session) = try await roleEnrollmentFixture(
            host: "expired.bell.test.invalid", issued: Date(timeIntervalSince1970: 0)
        )
        defer { session.invalidateAndCancel() }

        do {
            _ = try await recovery.finishEnrollment(add)
            XCTFail("An expired signed add must be refused.")
        } catch let error as LoginBillingError {
            XCTAssertEqual(error.code, "time_off")
        }
        XCTAssertEqual(recovery.pendingAdd, add)
        let registered = try await recovery.discardPendingAdd()
        XCTAssertNil(registered)
        XCTAssertNil(recovery.pendingAdd)
    }

    func testDiscardAfterLostAcceptReplyRecoversTheExistingRegistration() async throws {
        let (recovery, add, session) = try await roleEnrollmentFixture(host: "lost-reply.bell.test.invalid")
        defer { session.invalidateAndCancel() }

        do {
            _ = try await recovery.finishEnrollment(add)
            XCTFail("The acceptance reply should be lost.")
        } catch let error as LoginBillingError {
            XCTAssertEqual(error.code, "request_failed")
        }
        let registered = try await recovery.discardPendingAdd()
        XCTAssertEqual(registered?.entry, "same-entry")
        XCTAssertEqual(registered?.role, .child)
        XCTAssertNil(recovery.pendingAdd)
    }

    /// r4: approved while the server is already set, and the relaunch order, both send the kept add.
    func testAKeptAddIsSentOnceTheServerSessionIsReady() async throws {
        let (recovery, add, session) = try await roleEnrollmentFixture()
        defer { session.invalidateAndCancel(); UserDefaults.standard.removeObject(forKey: LocalAccount.pendingAddKey) }
        UserDefaults.standard.set(try JSONEncoder().encode(add), forKey: LocalAccount.pendingAddKey)
        let account = LocalAccount(productId: "p", passStore: InMemoryPassStore())
        XCTAssertTrue(account.hasPendingAdd)
        account.setPaid(nil, recovery: recovery)
        XCTAssertEqual(recovery.pendingAdd, add)
        let server = try XCTUnwrap(URL(string: "https://bell.test.invalid/"))
        // setPaid injected this recovery under the server's base, so no new one is made.
        XCTAssertEqual(recovery.base.absoluteString, "https://bell.test.invalid/api/device-roles")

        await account.resumePendingEntry { (server, false, .shared) }
        XCTAssertTrue(account.hasPendingAdd)
        // The fixture rejects the first request: the add stays and the card can say why.
        await account.resumePendingEntry { (server, true, .shared) }
        XCTAssertTrue(account.hasPendingAdd)
        XCTAssertNotNil(recovery.enrollmentFailure)
        // The next launch against a server that takes it: the stored add is sent with no button.
        let (accepting, _, other) = try await roleEnrollmentFixture(host: "accepts.bell.test.invalid")
        defer { other.invalidateAndCancel() }
        account.setPaid(nil, recovery: accepting)
        let accepted = try XCTUnwrap(URL(string: "https://accepts.bell.test.invalid/"))
        await account.resumePendingEntry { (accepted, true, .shared) }
        XCTAssertFalse(account.hasPendingAdd)
        XCTAssertNotNil(accepting.enrolled)
        XCTAssertNil(UserDefaults.standard.data(forKey: LocalAccount.pendingAddKey))
    }

    /// The view's resume flushes the add that the enrollment waiter is still sending; a second keys/accept answers add_used.
    func testAFlushDuringASendJoinsItInsteadOfSendingTheAddAgain() async throws {
        let (recovery, add, session) = try await roleEnrollmentFixture(host: "once.bell.test.invalid")
        defer { session.invalidateAndCancel() }
        DeviceRoleRecoveryProtocol.accepted.withLock { $0 = 0 }
        recovery.hold(add)
        async let first = recovery.finishEnrollment()
        async let second: Void = recovery.flush()
        _ = try await first
        await second
        XCTAssertEqual(DeviceRoleRecoveryProtocol.accepted.withLock { $0 }, 1)
        XCTAssertNil(recovery.enrollmentFailure)
        XCTAssertNil(recovery.pendingAdd)
    }

    private func roleEnrollmentFixture(host: String = "bell.test.invalid", issued: Date = Date()) async throws
        -> (RegisteredDeviceRecovery, Add, URLSession) {
        let appId = "dev.kitepon.bellbot"
        let keys = DeviceKeys(store: InMemoryPassStore())
        let child = try await keys.use(provider: "apple", subject: "test-account") {}
        let parent = DeviceKeys(store: InMemoryPassStore())
        _ = try await parent.use(provider: "apple", subject: "test-account") {}
        let add = try Keyholes.signAdd(appId: appId, key: child, role: .child, issued: issued, keys: parent)
        let base = try XCTUnwrap(URL(string: "https://\(host)/api/device-roles"))
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DeviceRoleRecoveryProtocol.self]
        let session = URLSession(configuration: configuration)
        let client = try KeyholeClient(origin: base, appId: appId, keys: keys, session: session)
        let form = LocalForm(rules: LocalAccount(productId: "p").rules, anchor: { ASPresentationAnchor() }, store: InMemoryPassStore())
        let recovery = RegisteredDeviceRecovery(base: base, form: form, client: client, keys: keys)

        return (recovery, add, session)
    }

    func testAPaidDeviceChecksItsOwnStoreAndTheQRIsOnlyForAnUnpaidOne() {
        let account = LocalAccount(productId: "p")
        XCTAssertFalse(account.checked)
        XCTAssertFalse(account.hasLiveContract)
        account.setPaid(nil)
        XCTAssertTrue(account.checked)
        XCTAssertFalse(account.hasLiveContract)
        account.setPaid(.init(productId: "p", until: nil, store: "apple"))
        XCTAssertTrue(account.hasLiveContract)
    }

    func testOnlyWhatIsLibraryQRReachesTheAnswer() async {
        let account = LocalAccount(productId: "p")
        let unused: (String) async throws -> Void = { _ in XCTFail("not a library link") }
        await account.open(link: URL(string: "https://example.com/join/dev.kitepon.bellbot#x")!, child: unused)
        await account.open(link: URL(string: "https://login-billing.kitepon.dev/other")!, child: unused)
        await account.open(link: URL(string: "https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#bad")!, child: unused)
        XCTAssertNil(account.message); XCTAssertNil(account.errorText)
    }

    // The sign-out itself needs the Keychain, which the unsigned test host does not have; the screen's word is the contract's (same as Windows, Linux, Android).
    func testTheSignOutWordIsTheOtherClientsWord() {
        XCTAssertEqual(AccountDeletionWords.signOut, "サインアウト")
    }

    /// Contract 1.74 11.13: two plain lines under the buttons; the lost-devices warning is gone.
    func testTheFootnoteIsTwoPlainLines() {
        XCTAssertEqual(LocalAccount.dataNotice, "BellTeamのデータは、ご自身のサーバーに保存されます。")
        XCTAssertTrue(LocalAccount.subscriptionNotice.contains("App Storeで管理され、自動で更新されます"))
        XCTAssertFalse((LocalAccount.dataNotice + LocalAccount.subscriptionNotice).contains("失う"))
    }

    func testTheGuidanceIsBellTeamsOwnWordForWord() {
        XCTAssertEqual(LocalAccount.signInGuidance, "すでにほかの端末で使っている方は、同じアカウントでサインインしてから、次に出るQRコードを使用中の端末のカメラで読んでください。")
        XCTAssertEqual(LocalAccount.qrGuidance, "親となる端末（課金操作をするカメラのあるスマートフォンがお勧め）のカメラでQRコードを読んでください。")
    }

    func testEveryBellTeamGoogleClientIsAnAcceptedAudience() {
        XCTAssertEqual(Set(LocalAccount.googleAudiences).count, 7)
        XCTAssertTrue(LocalAccount.googleAudiences.contains(LocalAccount.googleClientId ?? ""))
    }

    func testTheAppleServicesIdIsAnAcceptedAudience() {
        XCTAssertEqual(LocalAccount.appleServicesId, "dev.kitepon.bellbot.signin")
        XCTAssertTrue(LocalAccount(productId: "p").rules.audiences.contains("dev.kitepon.bellbot.signin"))
    }

    /// Owner 2026-11-24: one QR read, one approve prompt. The library asks on every answer; a sign-in between two answers must not ask again.
    func testOneQRReadAsksOnceAcrossTheSignIn() async throws {
        final class Count: @unchecked Sendable { var asked = 0, answers = 0, signIns = 0 }
        let count = Count()
        let result = try await LocalAccount.answerWithSignIn(
            ask: { _ in count.asked += 1; return true },
            answer: { confirm in
                count.answers += 1
                guard await confirm(nil) else { return .declined }
                if count.answers == 1 { throw LoginBillingError(code: "signin_required") }
                return .sent
            },
            signIn: { count.signIns += 1 })
        XCTAssertEqual([count.asked, count.answers, count.signIns], [1, 2, 1])
        XCTAssertEqual(String(describing: result), "sent")
        let declined = try await LocalAccount.answerWithSignIn(ask: { _ in count.asked += 1; return false }, answer: { confirm in await confirm(nil) ? .sent : .declined }, signIn: { XCTFail("no sign-in after a no") })
        XCTAssertEqual(String(describing: declined), "declined")
    }

    func testTheShippedGoogleClientIsTheOneInInfoPlist() {
        // Pinocchio's iOS client (a540-google-clients); Info.plist carries it and its reversed scheme.
        XCTAssertEqual(LocalAccount.googleClientId, "316260984663-ld7o5f8j3smgqu2h1va43lt4au031s3i.apps.googleusercontent.com")
        let types = Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]]
        let schemes = types?.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] } ?? []
        XCTAssertTrue(schemes.contains("com.googleusercontent.apps.316260984663-ld7o5f8j3smgqu2h1va43lt4au031s3i"))
    }
}

private final class DeviceRoleRecoveryProtocol: URLProtocol {
    static let accepted = OSAllocatedUnfairLock(initialState: 0)
    override class func canInit(with request: URLRequest) -> Bool {
        guard let host = request.url?.host else { return false }
        return host == "bell.test.invalid" || host.hasSuffix(".bell.test.invalid")
    }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url, request.httpMethod == "POST",
              request.value(forHTTPHeaderField: "Login-Billing-Key") != nil else {
            client?.urlProtocol(self, didFailWithError: URLError(.userAuthenticationRequired))
            return
        }
        let body: String
        let status: Int
        switch url.path {
        case "/api/device-roles/keys/me":
            if url.host == "offline.bell.test.invalid" {
                client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
                return
            }
            if url.host == "expired.bell.test.invalid" {
                status = 401
                body = #"{"error":"not_signed_in"}"#
            } else {
                status = 200
                body = #"{"entry":"same-entry","role":"child"}"#
            }
        case "/api/device-roles/keys/recovery":
            // A retry can find that this same key is already the parent.
            status = 200
            body = #"{"entry":"same-entry","role":"parent","parent":null}"#
        case "/api/device-roles/keys/accept":
            switch url.host {
            case "expired.bell.test.invalid":
                status = 401
                let now = Int64(Date().timeIntervalSince1970 * 1_000)
                body = #"{"error":"time_off","now":\#(now)}"#
            case "lost-reply.bell.test.invalid":
                client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
                return
            case "accepts.bell.test.invalid":
                status = 200
                body = #"{"entry":"same-entry","role":"child"}"#
            case "once.bell.test.invalid":
                let first = Self.accepted.withLock { $0 += 1; return $0 == 1 }
                status = first ? 200 : 409
                body = first ? #"{"entry":"same-entry","role":"child"}"# : #"{"error":"add_used"}"#
            default:
                status = 503
                body = #"{"error":"temporarily_unavailable"}"#
            }
        default:
            client?.urlProtocol(self, didFailWithError: URLError(.unsupportedURL))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
