import AuthenticationServices
import LoginBilling
import XCTest
@testable import BellBot

/// a540: the local form's words and the rules the app hands the library (contract 1.36 s10). The wire itself is the library's (its own tests and vectors).
@MainActor
final class LocalAccountTests: XCTestCase {
    func testWordsNameTheWayOutNotTheCode() {
        XCTAssertEqual(LocalAccount.words(LoginBillingError(code: "unreachable_same_wifi")), LocalWords.ja("unreachable_same_wifi"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "local_network_denied")).contains("ローカルネットワーク"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "other_account")).contains("同じアカウント"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "request_expired")).contains("新しいQR"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "request_invalid")).contains("最新版に更新"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "signin_required")).contains("サインイン"))
        XCTAssertTrue(LocalAccount.words(LoginBillingError(code: "signin_failed")).contains("サインインできませんでした"))
        XCTAssertEqual(LocalAccount.words(LoginBillingError(code: "zzz")), "処理できませんでした（zzz）。")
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
            XCTAssertEqual(error.code, "key_missing")
        }

        let role = try await RegisteredDeviceRecoveryCard.readRole(using: client)
        XCTAssertNil(role.entry)
        XCTAssertTrue(role.canEnroll)
    }

    func testRegisteredChildCanReachRecoveryWithoutKeptSignIn() async throws {
        let keys = DeviceKeys(store: InMemoryPassStore())
        _ = try await keys.use(provider: "apple", subject: "registered-child") {}
        let appId = "dev.kitepon.bellbot"
        let account = LocalAccount(productId: "p")
        let form = LocalForm(
            rules: account.rules,
            anchor: {
                XCTFail("An already completed promotion should not reopen sign-in.")
                return ASPresentationAnchor()
            },
            store: InMemoryPassStore(),
            keyholes: try LocalKeyholes(appId: appId, keys: keys)
        )
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DeviceRoleRecoveryProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let base = try XCTUnwrap(URL(string: "https://bell.test.invalid/api/device-roles"))
        let client = try KeyholeClient(origin: base, appId: appId, keys: keys, session: session)
        let recovery = RegisteredDeviceRecovery(base: base, form: form, client: client)

        let keptSignIn = await form.keptSignIn()
        XCTAssertNil(keptSignIn)
        let child = try await client.me()
        XCTAssertEqual(child.role, .child)
        let parent = try await RegisteredDeviceRecoveryCard.recoverRegisteredChild(recovery, provider: "apple")
        XCTAssertEqual(parent.entry, child.entry)
        XCTAssertEqual(parent.role, .parent)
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
            XCTAssertEqual(error.code, "network")
        }
        let registered = try await recovery.discardPendingAdd()
        XCTAssertEqual(registered?.entry, "same-entry")
        XCTAssertEqual(registered?.role, .child)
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
        let recovery = RegisteredDeviceRecovery(base: base, form: form, client: client)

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

    /// Contract 1.69 11.13 rule 1: the warning carries the Owner's privacy reason and the four points.
    func testThePurchaseWarningCarriesTheFourPoints() {
        XCTAssertTrue(LocalAccount.PurchaseWarning.privacy.contains("運営サーバーに個人を特定できる情報を、暗号化の有無にかかわらず一切持たないという個人情報保護の方針のため"))
        XCTAssertTrue(LocalAccount.PurchaseWarning.lost.contains("すべての子の端末を失うと"))
        XCTAssertTrue(LocalAccount.PurchaseWarning.child.contains("少なくとも1台登録"))
        XCTAssertTrue(LocalAccount.PurchaseWarning.child.contains("WindowsとLinuxのPCは子として登録できますが、親には昇格できません"))
        XCTAssertTrue(LocalAccount.PurchaseWarning.replace.contains("QRで親を引き継いでください"))
    }

    func testTheGuidanceIsBellTeamsOwnWordForWord() {
        XCTAssertEqual(LocalAccount.signInGuidance, "すでにほかの端末で使っている方は、同じアカウントでサインインしてから、次に出るQRコードを使用中の端末のカメラで読んでください。")
        XCTAssertEqual(LocalAccount.firstUseGuidance, "すでにほかの端末で使っている方は、サインインせずに「別の端末から参加する」を選んでください。")
        XCTAssertEqual(LocalAccount.freePeriodNotice, "最初の1か月は無料です（App Storeの初回無料特典）。無料期間のあとは月980円（税込）で、いつでも解約できます。")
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
            ask: { count.asked += 1; return true },
            answer: { confirm in
                count.answers += 1
                guard await confirm() else { return .declined }
                if count.answers == 1 { throw LoginBillingError(code: "signin_required") }
                return .sent
            },
            signIn: { count.signIns += 1 })
        XCTAssertEqual([count.asked, count.answers, count.signIns], [1, 2, 1])
        XCTAssertEqual(String(describing: result), "sent")
        let declined = try await LocalAccount.answerWithSignIn(ask: { count.asked += 1; return false }, answer: { confirm in await confirm() ? .sent : .declined }, signIn: { XCTFail("no sign-in after a no") })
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
