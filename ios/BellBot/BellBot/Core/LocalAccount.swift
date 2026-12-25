import AuthenticationServices
import LoginBilling
import os
import StoreKit
import SwiftUI
import UIKit

/// An opened join link goes to the request that waits for it (login-billing 1.60): each taker either takes it, says it is not its (qr_invalid, request_gone), or refuses it.
enum JoinLinks {
    enum Routed { case taken, refused(Error), gone, other }

    @MainActor static func route(_ text: String, takers: [(String) async throws -> Void]) async -> Routed {
        var gone = false
        for take in takers {
            do { try await take(text); return .taken }
            catch let error as LoginBillingError where error.code == "qr_invalid" { continue }
            catch let error as LoginBillingError where error.code == "request_gone" { gone = true }
            catch { return .refused(error) }
        }
        return gone ? .gone : .other
    }
}

@MainActor
final class RegisteredDeviceRecovery: ObservableObject {
    let base: URL
    let form: LocalForm
    let client: KeyholeClient
    let keys: DeviceKeys
    @Published private(set) var enrollmentCode: String?
    /// The QR of the open request, shown beside the code: the old parent reads it and the answer comes back over the LAN.
    @Published private(set) var enrollmentQR: String?
    /// Mirrors the one stored add (`LocalAccount.pendingAddKey`): every change is written back through `persist`.
    @Published private(set) var pendingAdd: Add? { didSet { persist?(pendingAdd) } }
    var persist: ((Add?) -> Void)?
    /// Every successful enrollment (waiter, kept add, retry button), whether or not a card is on screen.
    var onEnrolled: (() async -> Void)?
    /// True while the open request or the retained add is a parent hand-over (1.75), so the words name the right role.
    @Published private(set) var enrollmentHandOver = false
    /// Set when the LAN (or a pasted link) completed the enrollment; the card shows the new role at once.
    @Published private(set) var enrolled: KeyholeEntry?
    @Published private(set) var enrollmentFailure: String?
    /// Bumped when this device's role may have changed from outside the card (it approved a hand-over): the card reads the role again.
    @Published private(set) var roleVersion = 0
    private var enrollment: LocalRequest?
    private var waiter: Task<KeyholeEntry, Error>?
    private var sending: Task<KeyholeEntry, Error>?

    func roleChanged() { roleVersion += 1 }

    func lostRegistration() {
        enrolled = nil
        roleChanged()
    }

    #if DEBUG
    /// 画面確認用: the screen after the Apple / Google choice. The simulator has no Apple ID to sign in with, so the request's QR is a placeholder (the code is made on demand).
    func setPreviewEnrollment(qr: String, handOver: Bool) { enrollmentQR = qr; enrollmentHandOver = handOver }
    #endif

    init(base: URL, form: LocalForm, client: KeyholeClient, keys: DeviceKeys) {
        self.base = base
        self.form = form
        self.client = client
        self.keys = keys
    }

    var enrollmentExpiresAt: Date? { enrollment?.expiresAt }

    /// 1.73 (11.2): a parent needs no Apple or Google sign-in to start. The kept key (or a new unbound one) starts the entry; the first sign-in binds that same key in place.
    func startParent() async throws -> KeyholeEntry {
        _ = try keys.ensureUnboundKey()
        return try await client.start()
    }

    /// Layer 1: the entry this device already has, else a new one (the unbound key exists already).
    func openEntry() async throws {
        do { _ = try await client.me() }
        catch let error as LoginBillingError where error.code == "key_missing" || error.code == "not_signed_in" { _ = try await client.start() }
    }

    /// handOver: the person's choice to take the parent role from a working old parent (1.75: Settings only).
    /// The QR and the code both stay; the request waits for the LAN answer (the old parent reads the QR) and takes a pasted return link as well. Either one completes the enrollment once.
    func requestCode(provider: String, handOver: Bool) async throws {
        let request = try await form.makeRequest(provider: provider, handOver: handOver)
        do {
            try Task.checkCancellation()
            enrollment = request
            // 1.75: the QR shows after this one sign-in; the code is made only when the person asks (`boundCode`), with its own proof.
            enrollmentCode = request.code
            enrollmentQR = request.qr
            enrollmentHandOver = handOver
            enrollmentFailure = nil
            let waiting = Task { [weak self] in
                let outcome = try await request.awaitOutcome()
                guard let add = outcome.add, let self else { throw LoginBillingError(code: "request_invalid") }
                return try await self.completeEnrollment(add)
            }
            waiter = waiting
            Task { [weak self] in
                do { _ = try await waiting.value }
                catch let error as LoginBillingError where error.code == "request_gone" {}
                catch { self?.failEnrollment(error) }
            }
        } catch {
            request.close()
            throw error
        }
    }

    /// The join code of the open request, made on demand (one more identity proof); the same words a Layer-2 child uses.
    func boundCode() async throws -> String {
        guard let enrollment else { throw LoginBillingError(code: "request_gone") }
        let code = try await enrollment.boundCode()
        enrollmentCode = code
        return code
    }

    func cancelEnrollment() {
        enrollment?.close()
        clearRequest()
    }

    private func clearRequest() {
        enrollment = nil
        enrollmentCode = nil
        enrollmentQR = nil
        waiter = nil
    }

    private func failEnrollment(_ error: Error) {
        guard enrollment != nil || pendingAdd != nil else { return }
        enrollmentFailure = LocalAccount.words(error)
        if pendingAdd == nil { clearRequest() }
    }

    private func completeEnrollment(_ add: Add) async throws -> KeyholeEntry {
        clearRequest()
        let entry = try await finishEnrollment(add)
        enrolled = entry
        return entry
    }

    /// A pasted return link goes to the same open request; the one waiter finishes the enrollment, so the add is sent once.
    func takeEnrollment(_ link: String) async throws -> KeyholeEntry {
        guard enrollment != nil, let waiter else { throw LoginBillingError(code: "request_gone") }
        _ = try await form.take(link)
        return try await waiter.value
    }

    func hold(_ add: Add?) { pendingAdd = add }

    /// Sends a kept add with no button press. A failure keeps the add and shows why beside the retry controls.
    func flush() async {
        do {
            enrolled = try await finishEnrollment()
            roleChanged()
        } catch { report(error) }
    }

    func report(_ error: Error) { enrollmentFailure = LocalAccount.words(error) }

    func finishEnrollment(_ add: Add? = nil) async throws -> KeyholeEntry {
        if let add { pendingAdd = add }
        guard let pendingAdd else { throw LoginBillingError(code: "request_gone") }
        // Holding an add wakes `resumePendingEntry`, which flushes while the first send is in flight: join it, the server takes an add once (add_used).
        let send = sending ?? Task { [client] in try await client.sendAdd(pendingAdd) }
        sending = send
        defer { sending = nil }
        let entry = try await send.value
        self.pendingAdd = nil
        enrollmentFailure = nil
        enrollmentHandOver = false
        await onEnrolled?()
        return entry
    }

    func discardPendingAdd() async throws -> KeyholeEntry? {
        let entry: KeyholeEntry?
        do {
            entry = try await client.me()
        } catch let error as LoginBillingError where error.code == "key_missing" || error.code == "not_signed_in" {
            entry = nil
        }
        pendingAdd = nil
        enrollmentHandOver = false
        return entry
    }
}

/// 課金の確認（a540、契約1.36 10章「ローカルの形」）。ライブラリのLocalFormをそのまま使う。サーバーも運営も入らない。
/// 払っているこの端末は自分のStoreで確かめて開き、払っていない端末はQRを出して、払っているスマホの返事を同じLANの中で直接受ける。
@MainActor
final class LocalAccount: ObservableObject {
    struct Paid: Equatable {
        let productId: String
        let until: Date?
        let store: String
        // An Apple receipt may also come from a parent.
        var fromParent = false
    }
    struct Request: Equatable { let qr: String; let expiresAt: Date; var code: String? = nil }
    /// The answer that did not reach the wanting device over the LAN (login-billing 1.60): the link back to it, and why when the library says.
    struct Return: Identifiable, Equatable { let link: String; var id: String { link } }
    /// role: what the wanting device asks for as its hello says it (.parent = a hand-over of the parent role, 1.54); nil when none.
    struct ApprovalPrompt: Identifiable, Equatable { let id = UUID(); let role: KeyholeRole? }

    @Published private(set) var paid: Paid?
    /// 最初の読み取りが済んだか。済むまで「購読が必要」の壁は出さない。
    @Published private(set) var checked = false
    @Published private(set) var busy = false
    @Published private(set) var message: String?
    @Published private(set) var errorText: String?
    @Published private(set) var request: Request?
    @Published var returnLink: Return?
    /// 返事を送る前の確認。答えるまでライブラリは待つ。
    @Published private(set) var approval: ApprovalPrompt?
    /// 承認の結果の文（返事を送った・失敗の理由）。カメラのリンクで開いた時も見えるよう、根が出す。
    struct Outcome: Identifiable, Equatable { let id = UUID(); let text: String; let isError: Bool; var code: String? = nil; var title: String? = nil }
    @Published var outcome: Outcome?
    /// The library's code of the last failure, shown beside the plain sentence so the next report names it.
    private var errorCode: String?
    private var decision: CheckedContinuation<Bool, Never>?
    private var open: LocalRequest?
    private let form: LocalForm
    private var registeredRecovery: RegisteredDeviceRecovery?
    /// The role card keeps the parent's reply in a store of its own; `rolesForm` reads and clears it with or without a server.
    private let rolesStore: PassStore
    private let rolesForm: LocalForm
    /// A parent removed this device: the first screen stands even with a server set, until a paid state or the free start.
    @Published private(set) var removedByParent = UserDefaults.standard.bool(forKey: LocalAccount.removedKey)
    static let removedKey = "bellbot.localAccount.removedByParent"
    let rules: LocalRules
    /// The parent key of this device, shared by Layer 1 (made unbound, no sign-in) and the roles form (bound in place at the first sign-in).
    private let keys = DeviceKeys(store: KeychainPassStore(service: "dev.kitepon.loginbilling.keyholes.bellteam"))
    private var updates: Task<Void, Never>?
    /// The purchase this session just made and verified itself: the Store's entitlement list can lag behind it (Sandbox, 4G), so `start()` keeps it until it ends or the device signs out.
    private var verifiedPurchase: Paid?
    private static let log = Logger(subsystem: "app.bellteam.bellbot", category: "billing")
    let productId: String
    /// 「サインアウト」で立てる。立っている間は、この端末のStoreの購入を読まない（購入そのものは消えない）。購読する・購入を復元・スマホの返事で下ろす。
    static let signedOutKey = "bellbot.localSignedOut"
    /// F10: this device has signed in on Layer 2 (a request was made); the first screen then offers Sign Out and Delete Account.
    static let signInKey = "bellbot.localSignedIn"
    var hasSignIn: Bool { UserDefaults.standard.bool(forKey: Self.signInKey) }

    /// このアプリのGoogleクライアントID（Info.plistの`BellTeamGoogleClientID`）。無ければGoogleは出さない。
    static var googleClientId: String? {
        guard let text = Bundle.main.object(forInfoDictionaryKey: "BellTeamGoogleClientID") as? String, !text.isEmpty, !text.contains("$(") else { return nil }
        return text
    }

    /// 受け入れるGoogleのaudience: BellTeamのクライアントID全部（Web・iOS・Android・Desktop）。Android・Desktopのスマホ返事とQRの相手が、どのクライアントで作ったトークンでも通る（Windows `LocalFormIds.GoogleClientIds` と同じ並び）。
    static let googleAudiences = ["316260984663-ld7o5f8j3smgqu2h1va43lt4au031s3i.apps.googleusercontent.com", "316260984663-rmloup01smiuuv79m0tga49vtpobnsn4.apps.googleusercontent.com", "316260984663-4ks1an9gat7npa9fdkok70kadrsp80rt.apps.googleusercontent.com", "316260984663-7qi9ui73upodrlerlotlftk3vk82hprp.apps.googleusercontent.com", "316260984663-be6dklphci1vbljimpg3ljpr5nc19cvv.apps.googleusercontent.com", "316260984663-ktbg3e8931u0jv94c2fhccrig8ppau78.apps.googleusercontent.com", "316260984663-lofu7qohq45fhbfup8k3ottlgat415pk.apps.googleusercontent.com"]

    /// Apple's web sign-in (a Windows or Linux child) mints its token for the Services ID, not the bundle id; the phone that answers must list it.
    static let appleServicesId = "dev.kitepon.bellbot.signin"

    /// アプリ自身のKeychainグループ（共有拡張が持つ.shareではない）。未設定（試験の本体など）はnil＝既定。
    nonisolated static var passGroup: String? {
        guard let text = Bundle.main.object(forInfoDictionaryKey: "BellTeamPassKeychainGroup") as? String, !text.isEmpty, !text.contains("$(") else { return nil }
        return text
    }

    @MainActor static let anchor: @MainActor () -> ASPresentationAnchor = {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first { $0.activationState == .foregroundActive }
            ?? UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        return scene?.keyWindow ?? scene?.windows.first ?? ASPresentationAnchor()
    }

    /// BellTeam's own guidance (Owner, contract 1.50 11.12; the same words on every client): before the Apple / Google buttons, and beside the QR.
    static var qrLead: String { String(localized: "この端末にQRを出します。2台は同じネットワーク（同じLAN）につないでください。") }
    static var signInGuidance: String { String(localized: "すでにほかの端末で使っている方は、同じアカウントでサインインしてから、次に出るQRコードを使用中の端末のカメラで読んでください。") }
    static var qrGuidance: String { String(localized: "親となる端末（課金操作をするカメラのあるスマートフォンがお勧め）のカメラでQRコードを読んでください。") }
    /// 1.75 hand-over: the reader is the parent this device replaces, not a new parent.
    static var handOverQRGuidance: String { String(localized: "今の親端末（機種変更前の端末）のカメラでQRコードを読んでください。") }

    /// Layer 1 footnote (contract 1.74 11.13): at most two lines under the buttons. Never says what happens when every device is lost.
    static var dataNotice: String { String(localized: "BellTeamのデータは、ご自身のサーバーに保存されます。") }
    static var subscriptionNotice: String { String(localized: "購読はApp Storeで管理され、自動で更新されます。解約と復元もApp Storeからできます。") }

    @Published private(set) var hasPendingAdd = UserDefaults.standard.data(forKey: LocalAccount.pendingAddKey) != nil
    @Published private(set) var hasPendingEntry = UserDefaults.standard.bool(forKey: LocalAccount.entryPendingKey)

    var offersGoogle: Bool { rules.googleClientId != nil }
    var hasLiveContract: Bool { paid != nil }
    /// This device's own Store purchase (a parent's reply does not count): only such a device may start as a parent.
    var hasOwnStoreContract: Bool { paid?.fromParent == false }

    init(productId: String, bundleId: String = Bundle.main.bundleIdentifier ?? "", passStore: PassStore? = nil, rolesPassStore: PassStore? = nil) {
        self.productId = productId
        // shortcut: TestFlight and App Review purchase in the Sandbox, so the Sandbox is accepted in every build; upgrade when a Production-only build exists.
        let google = Self.googleClientId
        // The Play licensing public key (public, from Sielo/a540-play-license-key): an Android phone's reply is accepted here. Package name = this app's id on Play.
        let play = PlayRules(packageName: "dev.kitepon.bellbot", products: [productId], publicKey: "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAri9WbSLPgiw3xak9MEg8udMt8egmWdY7T3gM15nxWWPLmdWp08NXaXmDgRcHobfYn003GlaGxCzeZZktrJjjQHM28gteK4p2qnSkuVVkF9N/JIgyubCw7MQtu+jrsg24leLUfGJfOTHB5BO1sxr8g+x3HeKCfAlISaj/XpN0p6e05/lIf/vcQoDV3e72Dd5WXcDdoM9M7YCXhPSUFZ5ydxZSCOc/N/0uAvhXey/kEFjBu8rpth+n/a3gFzNDayXMcUri2yKazEww9EfDGbKoUrXQNGJOV91vpH5SKOV4IfgnHsoglxWkFTerfVUgVqrTUhV2Nh8kMPyEw2RUj/ZWQwIDAQAB")
        rules = LocalRules(apple: AppleRules(bundleIds: [bundleId], products: [productId], sandbox: true), play: play,
                           audiences: [bundleId, Self.appleServicesId] + Self.googleAudiences, googleClientId: google, appId: "dev.kitepon.bellbot")
        // Layer 2 asks for a child key too (1.75): the parent's add for this key is kept and sent to the server once one is entered (`resumePendingEntry`, §11.13 recoverParent). The app id is a valid constant.
        let keyholes = try! LocalKeyholes(appId: "dev.kitepon.bellbot", keys: keys)
        form = LocalForm(rules: rules, anchor: Self.anchor, store: passStore ?? KeychainPassStore(service: "dev.kitepon.loginbilling.local", accessGroup: Self.passGroup), keyholes: keyholes)
        // An injected main store means a test host with no Keychain: the role card's store is in memory too.
        rolesStore = rolesPassStore ?? (passStore == nil ? KeychainPassStore(service: "dev.kitepon.loginbilling.local.roles.bellteam") : InMemoryPassStore())
        rolesForm = LocalForm(rules: rules, anchor: Self.anchor, store: rolesStore)
        // A renewal or restore the Store delivers after launch (the device's copy can be behind on the first launch after an update) opens the app without 購入を復元.
        updates = Task { [weak self] in
            for await result in Transaction.updates {
                if case .verified(let transaction) = result {
                    Self.log.notice("store update id=\(transaction.id, privacy: .public) product=\(transaction.productID, privacy: .public) expires=\(String(describing: transaction.expirationDate), privacy: .public)")
                }
                await self?.start()
            }
        }
    }

    #if DEBUG
    /// 試験用: この端末の購読確認の結果を直接置く（StoreKitに触れない）。
    func setPaid(_ value: Paid?, recovery: RegisteredDeviceRecovery? = nil) {
        if let recovery { adopt(recovery) }
        paid = value
        checked = true
    }
    /// 画面確認用: the old parent's confirmation of a hand-over, without a second device (the library's own prompt is the same sheet).
    func setPreviewApproval(_ role: KeyholeRole) { approval = ApprovalPrompt(role: role) }
    /// 画面確認用: QRの待ち画面を、ライブラリへ触れずに出す。
    func setPreviewRequest(_ qr: String, code: String? = nil) { request = Request(qr: qr, expiresAt: Date().addingTimeInterval(600), code: code) }
    #endif

    func makeRegisteredDeviceRecovery(for body: URL, cookieStorage: HTTPCookieStorage) throws -> RegisteredDeviceRecovery {
        guard let origin = ServerOrigin.url(body.absoluteString) else { throw BellAPIError.notConfigured }
        let base = origin.appendingPathComponent("api").appendingPathComponent("device-roles")
        if let registeredRecovery, registeredRecovery.base == base { return registeredRecovery }
        registeredRecovery?.cancelEnrollment()
        registeredRecovery = nil
        let appId = "dev.kitepon.bellbot"
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = cookieStorage
        let session = URLSession(configuration: configuration, delegate: SecretRedirectDelegate(), delegateQueue: nil)
        let client = try KeyholeClient(origin: base, appId: appId, keys: keys, session: session)
        let keyholes = try LocalKeyholes(appId: appId, keys: keys, leave: { try await client.leave() })
        let form = LocalForm(
            rules: rules,
            anchor: Self.anchor,
            store: rolesStore,
            keyholes: keyholes
        )
        let recovery = RegisteredDeviceRecovery(base: base, form: form, client: client, keys: keys)
        adopt(recovery)
        return recovery
    }

    private func adopt(_ recovery: RegisteredDeviceRecovery) {
        recovery.hold(UserDefaults.standard.data(forKey: Self.pendingAddKey).flatMap { try? JSONDecoder().decode(Add.self, from: $0) })
        recovery.persist = { [weak self] in self?.setPendingAdd($0) }
        recovery.onEnrolled = { [weak self] in
            UserDefaults.standard.removeObject(forKey: Self.signedOutKey)
            await self?.start()
        }
        registeredRecovery = recovery
    }

    private func setPendingAdd(_ add: Add?) {
        if let add, let data = try? JSONEncoder().encode(add) { UserDefaults.standard.set(data, forKey: Self.pendingAddKey) }
        else { UserDefaults.standard.removeObject(forKey: Self.pendingAddKey) }
        hasPendingAdd = add != nil
    }

    func setEntryPending(_ pending: Bool) {
        if pending { UserDefaults.standard.set(true, forKey: Self.entryPendingKey) }
        else { UserDefaults.standard.removeObject(forKey: Self.entryPendingKey) }
        hasPendingEntry = pending
    }

    /// A signed-out or deleted account must not register on the next server connection.
    private func dropPending() {
        registeredRecovery?.cancelEnrollment()
        registeredRecovery?.hold(nil)
        setPendingAdd(nil)
        setEntryPending(false)
    }

    /// Check only actions that depend on the parent's approval. A keyless local approval predates registration.
    func checkApproval(using api: BellAPI) async throws {
        guard paid?.fromParent == true, let body = api.baseURL else { return }
        let recovery = try makeRegisteredDeviceRecovery(for: body, cookieStorage: api.cookieStorage)
        guard try recovery.keys.publicKey() != nil else { return }
        if recovery.pendingAdd != nil { await recovery.flush() }
        _ = try await currentRole(recovery)
        guard api.baseURL == body else { throw CancellationError() }
    }

    func currentRole(_ recovery: RegisteredDeviceRecovery) async throws -> KeyholeEntry? {
        let version = recovery.roleVersion
        do {
            return try await recovery.client.me()
        } catch let error as LoginBillingError where error.code == "key_missing" || error.code == "no_key" {
            return nil
        } catch let error as LoginBillingError where error.code == "not_signed_in" && error.status == 401 {
            guard recovery === registeredRecovery, recovery.roleVersion == version else { throw CancellationError() }
            // A first add awaiting acceptance does not establish a prior registration.
            guard UserDefaults.standard.data(forKey: Self.pendingAddKey) == nil else { throw error }
            let accepted = await receivedPass()
            let held = paid?.fromParent == true || accepted != nil || recovery.enrolled != nil
            if paid?.fromParent == true || accepted != nil {
                try await signOutPasses()
                if paid?.fromParent == true { paid = nil }
            }
            // keys/me answers 401 for any unknown key, so only a device that held a parent's approval and pays nothing itself was removed.
            if held, paid == nil { setRemovedByParent(true) }
            if recovery.enrolled != nil { recovery.lostRegistration() }
            return nil
        }
    }

    /// 起動時と前面に戻る時: この端末のStoreの購入と、受け取った返事の期限を読み直す。
    func start() async {
        let now = Date()
        var found: Paid?
        var refusal: String?
        let signedOut = UserDefaults.standard.bool(forKey: Self.signedOutKey)
        let own = signedOut ? [] : await form.ownPurchases()
        for purchase in own {
            do {
                let proof = try verifyAppleTransaction(purchase.jws, rules: rules.apple, now: now)
                Self.log.notice("own purchase product=\(proof.productId, privacy: .public) until=\(String(describing: proof.until), privacy: .public)")
                guard proof.productId == productId else { refusal = String(localized: "購入を確かめられませんでした（\("product_unknown")）。"); continue }
                found = Paid(productId: proof.productId, until: proof.until, store: "apple")
            } catch {
                Self.log.notice("own purchase product=\(purchase.productId, privacy: .public) refused code=\((error as? LoginBillingError)?.code ?? "unknown", privacy: .public)")
                refusal = Self.words(error)
            }
        }
        if signedOut { verifiedPurchase = nil }
        if found == nil, let own = verifiedPurchase, own.until.map({ $0 > now }) ?? true { found = own }
        // A purchase the device holds but this app refuses is shown with its code, not only logged (Owner 2026-12-08).
        if found == nil, errorText == nil, let refusal { errorText = refusal }
        if found == nil, let accepted = await receivedPass() {
            found = Paid(productId: accepted.productId, until: accepted.until, store: accepted.store, fromParent: true)
        }
        Self.log.notice("start own=\(own.count, privacy: .public) paid=\(found != nil, privacy: .public)")
        #if DEBUG
        // Screen checks (-bellbot-preview-paid): the simulator has no store contract, so the card says what the header says.
        if ProcessInfo.processInfo.arguments.contains("-bellbot-preview-paid") { found = Paid(productId: productId, until: nil, store: "apple") }
        #endif
        paid = found
        if found != nil { setRemovedByParent(false) }
        checked = true
    }

    /// The later of the two kept replies for this product (no end date is the latest).
    private func receivedPass() async -> LocalPaid? {
        [await form.paidUntil(), await rolesForm.paidUntil()]
            .compactMap { $0 }.filter { $0.productId == productId }
            .max { ($0.until ?? .distantFuture) < ($1.until ?? .distantFuture) }
    }

    private func signOutPasses() async throws {
        try await form.signOutLocal()
        try await (registeredRecovery?.form ?? rolesForm).signOutLocal()
    }

    func setRemovedByParent(_ removed: Bool) {
        if removed { UserDefaults.standard.set(true, forKey: Self.removedKey) }
        else { UserDefaults.standard.removeObject(forKey: Self.removedKey) }
        if removedByParent != removed { removedByParent = removed }
    }

    func purchase() async { await run { try await self.buy() } }

    private func buy() async throws {
        switch try await form.purchaseLocal(productId) {
        case .purchased(let own):
            UserDefaults.standard.removeObject(forKey: Self.signedOutKey)
            // Verify the purchase the Store just returned instead of waiting for the entitlement list; a refusal throws its code to the screen.
            let proof = try verifyAppleTransaction(own.jws, rules: rules.apple, now: Date())
            guard proof.productId == productId else { throw LoginBillingError(code: "product_unknown") }
            verifiedPurchase = Paid(productId: proof.productId, until: proof.until, store: "apple")
            message = String(localized: "購読が有効になりました。")
        case .cancelled: break
        case .pending: message = String(localized: "Appleで購入の承認を待っています。")
        }
    }

    /// Layer 1 primary button and Settings 購読する (contract 1.74 11.12/11.13): no sign-in, no intermediate sheet. The store's own entitlements decide: active means resume at once for 0 yen; none opens the native purchase sheet in this one tap, its returned proof verified at once (`buy`).
    /// `entry` is the product's step that starts the entry (it may do nothing while no server is set); it runs once the store says this device is paid.
    func startHere(entry: @escaping () async throws -> Void) async {
        await run {
            UserDefaults.standard.removeObject(forKey: Self.signedOutKey)
            await self.start()
            if !self.hasLiveContract {
                try await self.buy()
                guard self.verifiedPurchase != nil else { return }
            }
            try await self.startEntry(entry)
        }
    }

    /// 1.73: the parent key exists (unbound, no sign-in) before the entry step, which needs a server and does nothing without one.
    /// 1.74: a start that found no server is remembered (`entryPendingKey`, set by `openEntry(for:)`) and finished by `resumePendingEntry` once the server is entered.
    private func startEntry(_ entry: () async throws -> Void) async throws {
        _ = try keys.ensureUnboundKey()
        try await entry()
    }

    nonisolated static let entryPendingKey = "bellbot.localAccount.entryPending"
    /// The parent's add for this device's child key, kept until the server takes it (it is a signed statement, no secret).
    nonisolated static let pendingAddKey = "bellbot.localAccount.pendingAdd"

    /// What `resumePendingEntry` depends on. The view runs it again when any of these changes, in whatever order they arrive.
    struct EntryTrigger: Equatable {
        let server: URL?
        let bodyReady, live, own, add, entry: Bool
    }

    private var syncingPendingEntry = false
    private var resumeAgain = false

    func resumePendingEntry(for store: AppStore) async {
        await resumePendingEntry { (store.serverURL, store.bodyReady, store.api.cookieStorage) }
    }

    /// Sends a parent's kept add (this device becomes a child, §11.13 recoverParent) and finishes the entry a paid start left open.
    /// Not `run`: it must not be dropped while another action is busy, nor wipe that action's words. A failure keeps both for the next change or launch.
    func resumePendingEntry(_ state: () -> (URL?, Bool, HTTPCookieStorage)) async {
        if syncingPendingEntry { resumeAgain = true; return }
        syncingPendingEntry = true
        defer { syncingPendingEntry = false }
        repeat {
            resumeAgain = false
            let (server, bodyReady, cookies) = state()
            guard let server, bodyReady, hasPendingAdd || (hasPendingEntry && hasOwnStoreContract),
                  let recovery = try? makeRegisteredDeviceRecovery(for: server, cookieStorage: cookies) else { continue }
            if hasPendingAdd {
                await recovery.flush()
                if !hasPendingAdd { setEntryPending(false) }
            }
            // A device only approved by a parent never set the flag, so it never starts an entry of its own.
            if hasPendingEntry, hasOwnStoreContract {
                do {
                    try await recovery.openEntry()
                    setEntryPending(false)
                    recovery.roleChanged()
                } catch { recovery.report(error) }
            }
        } while resumeAgain
    }

    /// 「購入を復元」: App Storeの履歴を同期して、読み直す。
    func restore() async {
        await run {
            try await StoreKit.AppStore.sync()
            UserDefaults.standard.removeObject(forKey: Self.signedOutKey)
            await self.start()
            self.message = self.hasLiveContract ? String(localized: "購読を確認しました。") : String(localized: "このApple Accountに有効な購読はありません。")
        }
    }

    /// 払っていない端末: QRを出し、払っている端末の返事を待つ（10分で閉じる）。
    func showRequest(_ provider: String, handOver: Bool = false) async {
        guard !busy, open == nil else { return }
        busy = true
        message = nil
        errorText = nil
        do {
            let made = try await form.makeRequest(provider: provider, handOver: handOver)
            UserDefaults.standard.set(true, forKey: Self.signInKey)
            open = made
            request = Request(qr: made.qr, expiresAt: made.expiresAt, code: made.code)
            busy = false
            let outcome = try await made.awaitOutcome()
            if let add = outcome.add { setPendingAdd(add); registeredRecovery?.hold(add) }
            if let refused = outcome.refused { throw LoginBillingError(code: refused) }
            if outcome.paid != nil { UserDefaults.standard.removeObject(forKey: Self.signedOutKey) }
            message = outcome.paid == nil ? String(localized: "その端末には購読がありません。購読している端末で読み取ってください。") : String(localized: "購読を確認しました。")
        } catch { errorText = Self.words(error) }
        open = nil
        request = nil
        busy = false
        await start()
    }

    func cancelRequest() { open?.close() }

    /// The join code of the open Layer-2 request, made on demand (it needs one more identity proof).
    func boundCode() async throws -> String {
        guard let open else { throw LoginBillingError(code: "request_gone") }
        return try await open.boundCode()
    }

    /// A return link (lbr1) the parent copied, pasted on the waiting screen: the open request takes it, as when the link is opened.
    func takePasted(_ text: String) async {
        guard isLibraryQR(text) else { errorText = ApproveCodeWords.notACode; return }
        await run { _ = try await self.form.take(text) }
    }

    /// 払っている端末: 相手のQRを読んで、確認のあと、このStoreの購入の証明を返す。
    /// 端末のカメラやほかのアプリがリンク（https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#…）でこのアプリを開いた時。開かれた文字列はまずライブラリのisLibraryQRに渡し、trueの時だけ振り分ける：待っている要求の戻りのリンクは take、ほかは answer。アプリ側でQRやリンクの形を見分けない（契約1.53 11.12・1.60）。
    func open(link url: URL, child: @escaping (String) async throws -> Void) async {
        let text = url.absoluteString
        guard isLibraryQR(text) else { return }
        var takers: [(String) async throws -> Void] = [{ _ = try await self.form.take($0) }]
        // A return link can also answer the request the role card left open.
        if let recovery = registeredRecovery, recovery.enrollmentQR != nil { takers.append({ _ = try await recovery.takeEnrollment($0) }) }
        switch await JoinLinks.route(text, takers: takers + [child]) {
        case .taken: await start()
        case .refused(let error): outcome = Outcome(text: Self.words(error), isError: true, code: (error as? LoginBillingError)?.code, title: String(localized: "つなげませんでした"))
        case .gone: outcome = Outcome(text: Self.words(LoginBillingError(code: "request_gone")), isError: true, code: "request_gone", title: String(localized: "つなげませんでした"))
        case .other: await approve(text)
        }
    }

    /// 0.22.0のanswerもサインインのシートを開かない。サインインしていない端末はsignin_requiredで返るので、Appleでサインインしてから同じQRでもう一度だけ答える。
    /// 1回のQR読み取りで承認の問いは1回だけ（答えはサインイン後の2回目のanswerへ持ち越す）。終わりは必ず結果の文（返事を送った・理由つきの失敗）で、画面を問わず根で見せる。
    func approve(_ qr: String) async {
        outcome = nil
        returnLink = nil
        // F2: with a server the answer runs on the roles form, so the first sign-in binds the unbound parent key in place and the add is signed with it (§11.2); with none there is no entry to add to.
        let answering = registeredRecovery?.form ?? form
        await run {
            switch try await Self.answerWithSignIn(ask: { [weak self] role in await self?.ask(role) ?? false },
                                                   answer: { confirm in try await answering.answer(qr: qr, confirm: confirm) },
                                                   signIn: {
                guard let provider = await self.pickProvider() else { throw LoginBillingError(code: "signin_cancelled") }
                try await answering.signInLocal(provider)
            }) {
            case .sent: self.message = String(localized: "確認の返事を送りました。"); self.registeredRecovery?.roleChanged()
            case .noPurchase: self.errorText = String(localized: "この端末には購読がありません。先に購読してください。")
            case .declined: break
            case .returnLink(let link, _): self.returnLink = Return(link: link)
            }
        }
        if let text = errorText ?? message { outcome = Outcome(text: text, isError: errorText != nil, code: errorText == nil ? nil : errorCode) }
    }

    /// A pasted text is a code only when the library says so; then it goes the way a scanned text goes.
    func approvePasted(_ text: String) async {
        guard isLibraryQR(text) else { errorText = ApproveCodeWords.notACode; return }
        await approve(text)
    }

    /// The answer to one question, kept for the second answer after the sign-in (the library asks again on every answer).
    static func answerWithSignIn(ask: @escaping @Sendable (KeyholeRole?) async -> Bool,
                                 answer: (@escaping @Sendable (KeyholeRole?) async -> Bool) async throws -> LocalAnswer,
                                 signIn: () async throws -> Void) async throws -> LocalAnswer {
        let kept = Kept()
        let confirm: @Sendable (KeyholeRole?) async -> Bool = { role in
            if let value = kept.value { return value }
            let value = await ask(role); kept.value = value; return value
        }
        do { return try await answer(confirm) }
        catch let error as LoginBillingError where error.code == "signin_required" {
            try await signIn()
            return try await answer(confirm)
        }
    }

    private final class Kept: @unchecked Sendable { var value: Bool? }

    func answer(_ allow: Bool) {
        approval = nil
        decision?.resume(returning: allow)
        decision = nil
    }

    /// 「サインアウト」: この端末のサインイン（受け取った返事）を終えて、最初の画面へ戻る。Storeの購入は消さない。QRの待ちがあれば閉じる。
    func signOut() async {
        cancelRequest()
        returnLink = nil
        await run {
            try await self.signOutPasses()
            UserDefaults.standard.removeObject(forKey: Self.signInKey)
            UserDefaults.standard.set(true, forKey: Self.signedOutKey)
            self.dropPending()
        }
    }

    /// 「アカウントを削除」の1段目: この端末のサインインと、受け取った返事を消す。Storeの購入は消えない。失敗は握りつぶさず投げる。
    func removeLocal() async throws {
        try await signOutPasses()
        UserDefaults.standard.removeObject(forKey: Self.signInKey)
        setRemovedByParent(false)
        dropPending()
        await start()
    }

    /// The one approval path asks Apple or Google once when the device must sign in first; with no Google client it is Apple.
    @Published private(set) var choosingProvider = false
    private var providerChoice: CheckedContinuation<String?, Never>?

    func chooseProvider(_ provider: String?) {
        choosingProvider = false
        providerChoice?.resume(returning: provider)
        providerChoice = nil
    }

    private func pickProvider() async -> String? {
        guard offersGoogle else { return "apple" }
        return await withCheckedContinuation { providerChoice = $0; choosingProvider = true }
    }

    private func ask(_ role: KeyholeRole?) async -> Bool {
        await withCheckedContinuation { continuation in
            decision = continuation
            approval = ApprovalPrompt(role: role)
        }
    }

    /// 1回に1つだけ。購入・返事の送信は非冪等なので自動では再送せず、失敗は理由を出す。
    private func run(_ work: () async throws -> Void) async {
        guard !busy else { return }
        busy = true
        message = nil
        errorText = nil
        errorCode = nil
        do { try await work() }
        catch let error as LoginBillingError where error.code == "signin_cancelled" {}
        catch { errorText = Self.words(error); errorCode = (error as? LoginBillingError)?.code }
        busy = false
        await start()
    }

    /// LocalWords is Japanese only; other languages get the app's own sentence.
    static func localWords(_ code: String) -> String? {
        guard let ja = LocalWords.ja(code) else { return nil }
        if AppLanguage.isJapanese { return ja }
        switch code {
        case "local_network_denied": return String(localized: "ローカルネットワークの使用が許可されていません。設定でこのアプリの「ローカルネットワーク」をオンにして、新しいQRを読み直してください。")
        case "not_answering": return String(localized: "QRを出している端末が応答しません。その端末のファイアウォールでアプリの通信を許可して、新しいQRを読み直してください。")
        case "unreachable_same_wifi": return String(localized: "QRを出している端末と同じネットワークにつながっていません。同じネットワークにつないで、新しいQRを読み直してください。")
        default: return nil
        }
    }

    static func words(_ error: Error) -> String {
        let code = (error as? LoginBillingError)?.code ?? "unknown"
        // 1.61: the local-network causes carry the library's own sentence.
        // F5(1): an off-LAN device cannot reach the QR shower, so name the Join Code too (Android ApprovePanel). Not in localWords: the return-link sheet shares it.
        if let text = localWords(code) { return code == "unreachable_same_wifi" ? text + "\n" + JoinCodeWords.ownHint : text }
        switch code {
        case "qr_invalid", "sealed_invalid": return String(localized: "QRが正しくありません。相手の画面で新しいQRを出してください。")
        // 0.21.1: two devices on different versions end here, so the text sends the person to update both devices (Mint; the sentence is Neon's shared Core text, Tronie 2026-11-24).
        case "request_invalid", "other_request": return String(localized: "QRが正しくないか、相手の端末のBellTeamが古い可能性があります。2台とも最新版に更新してから、相手の画面で新しいQRを出してください。")
        case "other_account": return String(localized: "別のアカウントです。相手の端末と同じアカウントでサインインしてください。")
        case "request_expired", "request_gone": return String(localized: "QRの待ち時間（10分）が過ぎました。新しいQRを出してください。")
        case "device_refused": return String(localized: "相手が返事を受け取りませんでした。相手の画面で新しいQRを出してください。")
        case "connection_closed": return String(localized: "相手との接続が途中で切れました。新しいQRでもう一度お試しください。")
        case "signin_required": return String(localized: "サインインしてから、もう一度お試しください。")
        case "signin_failed": return String(localized: "サインインできませんでした。もう一度お試しください。")
        case "ended": return String(localized: "購読の期間が終わっています。新しいQRを出してください。")
        case "not_paid", "revoked", "proof_invalid", "not_this_app", "product_unknown", "sandbox_refused": return String(localized: "購入を確かめられませんでした。")
        case "purchase_failed", "purchase_unverified": return String(localized: "購入を完了できませんでした。もう一度お試しください。")
        case "bad_request", "provider_unsupported": return String(localized: "この端末ではそのアカウントでサインインできません。")
        case "network": return String(localized: "つながりません。ネットワークを確かめて、もう一度お試しください。")
        default: return String(localized: "処理できませんでした。")
        }
    }
}
