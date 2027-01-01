import Combine
import UIKit
import UserNotifications

struct BellNotificationRoute: Equatable {
    let server: String
    let target: ChatTarget
    let requestID: String?

    init?(userInfo: [AnyHashable: Any]) {
        // 通知拡張が Communication Notification へ書き換えても、開く先は bellteam の botId / roomId のまま。
        guard let value = userInfo["bellteam"] as? [String: Any],
              let server = value["server"] as? String,
              let url = ServerOrigin.url(server),
              let kind = value["kind"] as? String, ["reply", "secret_request", "owner_question"].contains(kind),
              let botID = value["botId"] as? String, !botID.isEmpty else { return nil }
        self.server = url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        if let roomID = value["roomId"] as? String, !roomID.isEmpty { target = .room(roomID) }
        else { target = .bot(botID) }
        requestID = kind == "secret_request" ? value["requestId"] as? String : nil
    }

    func belongs(to url: URL?) -> Bool {
        url?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == server
    }
}

/// 更新の通知。`bellteam`が`server`・`kind`・`messageId`の3keyだけの時に限り受け取る。
struct BellUpdateRoute: Equatable {
    let server: String

    init?(userInfo: [AnyHashable: Any]) {
        guard let value = userInfo["bellteam"] as? [String: Any], value.count == 3,
              let server = value["server"] as? String, let url = ServerOrigin.url(server),
              value["kind"] as? String == "update",
              let messageID = value["messageId"] as? String,
              messageID.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { return nil }
        self.server = url.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    func belongs(to url: URL?) -> Bool {
        url?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == server
    }
}

@MainActor
final class BellNotifications: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = BellNotifications()
    private let machine = StateMachineRunner("push-registration.machine.json")
    private var watch: AnyCancellable?
    @Published var statusText = String(localized: "未設定")
    @Published var errorText: String?
    /// What the OS says about this app's notifications; nil until first read (`refreshAuthorization`).
    @Published private(set) var authorization: OSNotificationAuthorization?
    /// True once this device's token was accepted by the server in this launch.
    var registered: Bool { machine.isIn("device.registered") || machine.isIn("device.renewing") }
    /// The last registration failure in plain words (the raw reason stays in `errorText`); nil while fine.
    @Published private(set) var failure: String?
    var registering: Bool { machine.isIn("device.registering") || machine.isIn("device.renewing") }
    var visibleConversation: ChatTarget?
    var onOpen: ((BellNotificationRoute) -> Void)? {
        didSet {
            if let pendingRoute, let onOpen { self.pendingRoute = nil; onOpen(pendingRoute) }
        }
    }
    var onOpenUpdate: ((BellUpdateRoute) -> Void)? {
        didSet {
            if let pendingUpdateRoute, let onOpenUpdate { self.pendingUpdateRoute = nil; onOpenUpdate(pendingUpdateRoute) }
        }
    }
    private var pendingRoute: BellNotificationRoute?
    private var pendingUpdateRoute: BellUpdateRoute?
    private var api: BellAPI?
    private var token: String?
    var pushToken: String? { token }
    /// 通知トークンが変わった時（ホームのチケットを新しい値で証明し直す）。
    var onTokenChange: (() -> Void)?
    private var attached: Bool { machine.isIn("attachment.attached") }
    private var registrationTask: Task<Void, Never>?

    override init() {
        super.init()
        watch = machine.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }
    }

    func refreshAuthorization() async {
        authorization = OSNotificationAuthorization(await UNUserNotificationCenter.current().notificationSettings().authorizationStatus)
    }

    func activate(api: BellAPI) async {
        guard !machine.isIn("activation.asking") else { return }
        machine.take("ACTIVATE")
        defer { machine.take("ASKED") }
        self.api = api
        errorText = nil
        failure = nil
        var stage = "server_status"
        var started = DispatchTime.now().uptimeNanoseconds
        do {
            let server: PushServerStatus = try await api.get("/api/notifications")
            guard attached else { return }
            guard server.configured, server.environments.contains(try Self.environment()) else {
                machine.take("STOPPED")
                statusText = String(localized: "サーバーで通知が設定されていません")
                failure = String(localized: "サーバーに、この端末へ通知を送る設定がありません。")
                return
            }
            let center = UNUserNotificationCenter.current()
            stage = "authorization"
            started = DispatchTime.now().uptimeNanoseconds
            var settings = await center.notificationSettings()
            if settings.authorizationStatus == .notDetermined {
                _ = try await center.requestAuthorization(options: [.alert, .sound])
                settings = await center.notificationSettings()
            }
            authorization = OSNotificationAuthorization(settings.authorizationStatus)
            guard authorization == .authorized else {
                machine.take("STOPPED")
                statusText = String(localized: "端末の設定で通知がオフです")
                return
            }
            guard attached else { return }
            machine.take("REQUESTED")
            statusText = String(localized: "通知を登録しています")
            UIApplication.shared.registerForRemoteNotifications()
        } catch {
            machine.take("STOPPED")
            statusText = String(localized: "通知を登録できませんでした")
            errorText = error.localizedDescription
            failure = String(localized: "通知を登録できませんでした。通信と端末の通知設定を確かめて、もう一度試してください。")
            api.diagnostics.reportPush(error, stage: stage, elapsedMilliseconds: BellDiagnostics.elapsedMilliseconds(since: started))
        }
    }

    func receivedToken(_ data: Data) {
        token = data.map { String(format: "%02x", $0) }.joined()
        onTokenChange?()
        guard attached else { return }
        registrationTask = Task { await registerToken() }
    }

    private func registerToken() async {
        guard attached, let api, let server = api.baseURL?.absoluteString, let token else { return }
        let started = DispatchTime.now().uptimeNanoseconds
        do {
            let previous = UserDefaults.standard.string(forKey: "bellbot.pushToken")
            let _: PushRegistration = try await api.post("/api/notifications/devices",
                body: PushDevice(token: token, environment: try Self.environment(), server: server, previousToken: previous))
            UserDefaults.standard.set(token, forKey: "bellbot.pushToken")
            statusText = String(localized: "返信・入力要求を通知します")
            errorText = nil
            failure = nil
            machine.take("ACCEPTED")
        } catch {
            statusText = String(localized: "通知を登録できませんでした")
            errorText = error.localizedDescription
            machine.take("FAILED")
            failure = String(localized: "通知を登録できませんでした。通信と端末の通知設定を確かめて、もう一度試してください。")
            api.diagnostics.reportPush(error, stage: "register_device", elapsedMilliseconds: BellDiagnostics.elapsedMilliseconds(since: started))
        }
    }

    func registrationFailed(_ error: Error) {
        statusText = String(localized: "Appleの通知サービスへ登録できませんでした")
        errorText = String(localized: "通信状態と端末の通知設定を確認してください。")
        machine.take("FAILED")
        failure = String(localized: "Appleの通知サービスへ登録できませんでした。通信状態を確かめて、もう一度試してください。")
        BellDiagnostics.shared.reportPush(error, stage: "apns_token")
    }

    func detach() async {
        machine.take("DETACH")
        UIApplication.shared.unregisterForRemoteNotifications()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        await registrationTask?.value
        if let api, let token = UserDefaults.standard.string(forKey: "bellbot.pushToken") {
            let started = DispatchTime.now().uptimeNanoseconds
            do {
                let _: PushRegistration = try await api.post("/api/notifications/unregister", body: PushToken(token: token))
                UserDefaults.standard.removeObject(forKey: "bellbot.pushToken")
            } catch { api.diagnostics.reportPush(error, stage: "unregister", observation: .notificationDetach, elapsedMilliseconds: BellDiagnostics.elapsedMilliseconds(since: started)) }
        }
        api = nil
        token = nil
        pendingRoute = nil
        pendingUpdateRoute = nil
        visibleConversation = nil
        statusText = String(localized: "未設定")
        machine.take("DETACHED")
        failure = nil
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
        willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        Task { @MainActor in
            let userInfo = notification.request.content.userInfo
            if let update = BellUpdateRoute(userInfo: userInfo), update.belongs(to: api?.baseURL), attached {
                completionHandler([.banner, .list, .sound]); return
            }
            guard let route = BellNotificationRoute(userInfo: userInfo),
                  route.belongs(to: api?.baseURL), attached else { completionHandler([]); return }
            completionHandler(visibleConversation == route.target ? [] : [.banner, .list, .sound])
        }
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        Task { @MainActor in
            let userInfo = response.notification.request.content.userInfo
            if let route = BellNotificationRoute(userInfo: userInfo) {
                if let onOpen { onOpen(route) } else { pendingRoute = route }
            } else if let route = BellUpdateRoute(userInfo: userInfo) {
                if let onOpenUpdate { onOpenUpdate(route) } else { pendingUpdateRoute = route }
            }
            completionHandler()
        }
    }

    static func environment() throws -> String {
        guard let value = Bundle.main.object(forInfoDictionaryKey: "BellTeamPushEnvironment") as? String,
              ["development", "production"].contains(value) else {
            throw BellAPIError.server(String(localized: "アプリの通知環境が正しく設定されていません。"))
        }
        return value
    }
}

final class BellNotificationAppDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = BellNotifications.shared
        return true
    }
    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        BellNotifications.shared.receivedToken(deviceToken)
    }
    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        BellNotifications.shared.registrationFailed(error)
    }
}

private struct PushServerStatus: Decodable { let configured: Bool; let environments: [String] }
private struct PushDevice: Encodable { let token: String; let environment: String; let server: String; let previousToken: String? }
private struct PushToken: Encodable { let token: String }
private struct PushRegistration: Decodable { let registered: Bool }
