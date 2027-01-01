import Foundation
import Darwin
import MetricKit
import Network
import OSLog
import UIKit

struct BellAppStateSnapshot: Sendable {
    let state: String
    let changedAt: Date
    let changedContinuousTick: UInt64
    let revision: UInt64
    /// 裏に回った回数。要求の開始と終了で違えば、その間にOSがアプリを止め得た。
    var backgroundEntries: UInt64 = 0
}

struct BellRequestAttempt {
    let startedAt: Date
    let startedContinuousTick: UInt64
    let finishedAt: Date
    let elapsedMonotonicMs: Int
    let elapsedContinuousMs: Int
    let appStateAtStart: BellAppStateSnapshot
    let appStateAtEnd: BellAppStateSnapshot
    let returnedResponse: Bool
    let errorCode: Int?
    let metrics: URLSessionTaskMetrics?
}

/// What the path observer knows at one moment. nil interface: no update yet.
struct BellPathSnapshot: Equatable, Sendable {
    var interface: String? = nil
    var changedTick: UInt64? = nil
}

/// A change is any update that differs from the previous one, so a switch inside one interface type counts.
struct BellPathState<Path: Equatable> {
    private var path: Path?
    private(set) var snapshot = BellPathSnapshot()

    mutating func update(_ new: Path, interface: String, tick: UInt64) {
        if let path, path != new { snapshot.changedTick = tick }
        path = new
        snapshot.interface = interface
    }
}

/// Network values of one attempt of a failed request (diagnostic-routes.md). Never an address or an interface name.
/// Kept apart from BellRequestAttempt, which decides whether a suspended request is reported at all.
struct BellNetworkAttempt {
    let metrics: URLSessionTaskMetrics?
    let error: Error?
    let pathAtStart: BellPathSnapshot
    let pathAtEnd: BellPathSnapshot
    let endedTick: UInt64

    static func addressFamily(_ address: String?) -> String {
        guard let address else { return "unknown" }
        return address.contains(":") ? "ipv6" : "ipv4"
    }

    static func matching(_ value: String?, _ pattern: String) -> String {
        guard let value, value.range(of: pattern, options: .regularExpression) != nil else { return "unknown" }
        return value
    }

    func log(prefix: String) -> String {
        var result = ""
        func line(_ name: String, _ value: String?) { result += "\n\(prefix)\(name)=\(value ?? "unknown")" }
        func time(_ date: Date?) -> String? { date.map { String(Int64($0.timeIntervalSince1970 * 1000)) } }
        let transaction = metrics?.transactionMetrics.last
        let response = transaction?.response as? HTTPURLResponse
        let userInfo = (error as NSError?)?.userInfo
        let underlying = userInfo?[NSUnderlyingErrorKey] as? NSError
        let connected = transaction?.remoteAddress == nil ? nil : transaction

        line("network_protocol", Self.matching(transaction?.networkProtocolName, "^(h3|h2|http/1\\.1)$"))
        line("underlying_error_domain", Self.matching(underlying?.domain, "^[A-Za-z0-9._]{1,100}$"))
        line("underlying_error_code", underlying.map { String($0.code) })
        // Undocumented keys; absent is normal.
        line("cfstream_error_domain", (userInfo?["_kCFStreamErrorDomainKey"] as? Int).map(String.init))
        line("cfstream_error_code", (userInfo?["_kCFStreamErrorCodeKey"] as? Int).map(String.init))
        line("response_body_bytes_received", transaction.map { String($0.countOfResponseBodyBytesReceived) })
        // The header is the encoded length, the same unit as the received bytes.
        line("response_body_bytes_expected", Self.matching(response?.value(forHTTPHeaderField: "Content-Length"), "^[0-9]{1,18}$"))
        line("cellular", connected.map { String($0.isCellular) })
        line("expensive", connected.map { String($0.isExpensive) })
        line("constrained", connected.map { String($0.isConstrained) })
        line("multipath", connected.map { String($0.isMultipath) })
        line("proxy", connected.map { String($0.isProxyConnection) })
        line("address_family", Self.addressFamily(transaction?.remoteAddress))
        line("metrics_dns_start_ms", time(transaction?.domainLookupStartDate))
        line("metrics_dns_end_ms", time(transaction?.domainLookupEndDate))
        line("metrics_tls_start_ms", time(transaction?.secureConnectionStartDate))
        line("metrics_tls_end_ms", time(transaction?.secureConnectionEndDate))
        line("cf_ray", Self.matching(response?.value(forHTTPHeaderField: "cf-ray"), "^[0-9a-f]{16}-[A-Z]{3}$"))
        line("path_interface_at_start", pathAtStart.interface)
        line("path_interface_at_end", pathAtEnd.interface)
        line("path_changed_ms_before_end", pathAtEnd.interface == nil ? nil
            : pathAtEnd.changedTick.map { String((endedTick > $0 ? endedTick - $0 : 0) / 1_000_000) } ?? "no_change_observed")
        return result
    }

    static let osVersion: String = {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        return "\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
    }()

    static let deviceModel: String = {
        #if targetEnvironment(macCatalyst)
        var size = 0
        guard sysctlbyname("hw.model", nil, &size, nil, 0) == 0, size > 0 else { return "unknown" }
        var buffer = [CChar](repeating: 0, count: size)
        guard sysctlbyname("hw.model", &buffer, &size, nil, 0) == 0 else { return "unknown" }
        return String(cString: buffer)
        #else
        var system = utsname()
        guard uname(&system) == 0 else { return "unknown" }
        return withUnsafeBytes(of: &system.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        #endif
    }()
}

/// 失敗した要求だけに添える計測値。URL、query、本文、識別子は記録しない。
/// 読み取りに失敗した要求。DecodingErrorの種類は変えず、Contextへ載せて運ぶ。
struct BellDecodingSite: Error {
    let route: String
    let status: Int?
    let underlying: Error?
}

extension DecodingError {
    func located(route: String, status: Int?) -> DecodingError {
        func located(_ context: Context) -> Context {
            Context(codingPath: context.codingPath, debugDescription: context.debugDescription,
                    underlyingError: BellDecodingSite(route: route, status: status,
                                                      underlying: context.underlyingError))
        }
        switch self {
        case .typeMismatch(let type, let context): return .typeMismatch(type, located(context))
        case .valueNotFound(let type, let context): return .valueNotFound(type, located(context))
        case .keyNotFound(let key, let context): return .keyNotFound(key, located(context))
        case .dataCorrupted(let context): return .dataCorrupted(located(context))
        @unknown default: return self
        }
    }

    /// 型で定義した項目名と配列の位置だけを残す。辞書の動的なキーとdebugDescriptionは本文を含み得る。
    private static func safeName(_ key: CodingKey) -> String {
        if String(describing: type(of: key)) == "CodingKeys" { return key.stringValue }
        // 数字だけの辞書キーもintValueを持つ。配列の位置だけが "Index N" の名前になる。
        if let index = key.intValue, key.stringValue == "Index \(index)" { return "[\(index)]" }
        return "*"
    }

    var diagnosticLog: String {
        let context: Context?
        var result = ""
        switch self {
        case .typeMismatch(_, let value), .valueNotFound(_, let value), .dataCorrupted(let value): context = value
        case .keyNotFound(let key, let value):
            context = value
            result += "\ndecoding_key=\(Self.safeName(key))"
        @unknown default: context = nil
        }
        guard let context else { return result }
        result += "\ndecoding_path=\(context.codingPath.map(Self.safeName).joined(separator: "."))"
        if let site = context.underlyingError as? BellDecodingSite {
            result += "\ndecoding_route=\(site.route)"
            if let status = site.status { result += "\ndecoding_http_status=\(status)" }
        }
        return result
    }
}

struct BellRequestTrace {
    static let userInfoKey = "BellTeamRequestTrace"
    let route: String
    let method: String
    let startedAt: Date
    let failedAt: Date
    let appStateAtStart: String
    let attempts: Int
    let metrics: URLSessionTaskMetrics?
    var attemptDetails: [BellRequestAttempt] = []
    var networkAttempts: [BellNetworkAttempt] = []
    var requestTimeoutMs: Int? = nil
    var sessionTimeoutMs: Int? = nil
    var callerContext: String? = nil
    var serverDiagnostic: String? = nil
    var serverErrorCode: String? = nil

    /// 失敗応答の本文から、サーバーの固定の失敗符号だけを読む。人向けの文や値付きの文は残さない。
    static func serverErrorCode(from body: Data) -> String? {
        struct ErrorBody: Decodable { let error: String }
        guard let code = (try? JSONDecoder().decode(ErrorBody.self, from: body))?.error,
              code.wholeMatch(of: /[A-Z0-9_]{1,100}/) != nil else { return nil }
        return code
    }

    /// 500応答が返した保存済み診断の参照を、この応答の値だけから作る。欠落・形式不正はunknownにする。
    static func serverDiagnostic(from response: URLResponse) -> String? {
        guard let http = response as? HTTPURLResponse, http.statusCode == 500 else { return nil }
        func header(_ name: String, valid: (String) -> Bool) -> String {
            http.value(forHTTPHeaderField: name).flatMap { valid($0) ? $0 : nil } ?? "unknown"
        }
        let timestamp = ISO8601DateFormatter()
        timestamp.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let fingerprint = header("X-BellTeam-Diagnostic-Fingerprint") {
            $0.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil
        }
        let count = header("X-BellTeam-Diagnostic-Occurrence-Count") { text in
            Int(text).map { $0 > 0 && String($0) == text } ?? false
        }
        let receivedAt = header("X-BellTeam-Diagnostic-Received-At") { timestamp.date(from: $0) != nil }
        return "server_diagnostic_fingerprint=\(fingerprint)\nserver_diagnostic_occurrence_count=\(count)\nserver_diagnostic_received_at=\(receivedAt)"
    }

    /// 読み取り失敗の記録には、問合せと生成IDを含めない。
    static func decodingRoute(for path: String) -> String {
        route(for: String(path.prefix { $0 != "?" }))
            .replacingOccurrences(of: "(bot|room)-[0-9a-f]{8}", with: ":id", options: .regularExpression)
    }

    static func route(for path: String) -> String {
        let parts = path.split(separator: "/").map(String.init)
        guard parts.first == "api", parts.count >= 2 else { return "other" }
        if parts.count == 2, ["ai-control", "goals", "harness-auth", "notifications", "schedules", "setup", "user-rules"].contains(parts[1]) {
            return "/api/" + parts[1]
        }
        // 所有者・ファイル名・認証の種類は残さず、経路の型だけで見分ける。
        if parts.count == 3, parts[1] == "harness-auth" { return "/api/harness-auth/:id" }
        if parts.count == 4, parts[1] == "message-images" { return "/api/message-images/:id/:id" }
        switch parts[1] {
        case "events", "queue", "session", "subscription", "models", "settings", "bots", "rooms", "owner":
            var safe = parts
            if ["bots", "rooms"].contains(parts[1]), safe.count > 2 {
                let prefix = parts[1] == "bots" ? "bot-" : "room-"
                let suffix = safe[2].dropFirst(prefix.count)
                let generated = safe[2].hasPrefix(prefix) && suffix.count == 8
                    && suffix.allSatisfy { "0123456789abcdef".contains($0) }
                if !generated { safe[2] = ":id" }
            }
            if parts[1] == "settings", safe.count > 2 { safe[2] = ":id" }
            if safe.count > 4 { safe[4] = ":id" }
            if safe.count > 5 { safe = Array(safe.prefix(5)) }
            if ["events", "queue", "session", "models", "owner"].contains(parts[1]) { safe = Array(safe.prefix(2)) }
            return "/" + safe.joined(separator: "/")
        default: return "/api/other"
        }
    }

    static func from(_ error: Error) -> Self? {
        if let url = error as? URLError { return url.userInfo[userInfoKey] as? Self }
        if case BellAPIError.httpStatus(_, _, let trace) = error { return trace }
        return nil
    }

    var log: String {
        let milliseconds: (Date) -> Int64 = { Int64($0.timeIntervalSince1970 * 1000) }
        var result = "\nrequest_route=\(route)\nrequest_method=\(method)"
        result += "\nrequest_started_at_ms=\(milliseconds(startedAt))\nrequest_failed_at_ms=\(milliseconds(failedAt))"
        result += "\napp_state_at_request_start=\(appStateAtStart)\nrequest_attempts=\(attempts)"
        result += "\nos_version=\(BellNetworkAttempt.osVersion)\ndevice_model=\(BellNetworkAttempt.deviceModel)"
        if let serverDiagnostic { result += "\n\(serverDiagnostic)" }
        if let requestTimeoutMs { result += "\nrequest_timeout_interval_ms=\(requestTimeoutMs)" }
        if let sessionTimeoutMs { result += "\nsession_timeout_interval_for_request_ms=\(sessionTimeoutMs)" }
        result += Self.metricsLog(metrics, prefix: "")
        for (index, attempt) in attemptDetails.enumerated() {
            let prefix = "attempt_\(index + 1)_"
            result += "\n\(prefix)started_at_ms=\(milliseconds(attempt.startedAt))"
            result += "\n\(prefix)started_continuous_ms=\(attempt.startedContinuousTick / 1_000_000)"
            result += "\n\(prefix)finished_at_ms=\(milliseconds(attempt.finishedAt))"
            result += "\n\(prefix)elapsed_wall_ms=\(milliseconds(attempt.finishedAt) - milliseconds(attempt.startedAt))"
            result += "\n\(prefix)elapsed_monotonic_ms=\(attempt.elapsedMonotonicMs)"
            result += "\n\(prefix)elapsed_continuous_ms=\(attempt.elapsedContinuousMs)"
            result += "\n\(prefix)app_state_at_start=\(attempt.appStateAtStart.state)"
            result += "\n\(prefix)app_state_at_end=\(attempt.appStateAtEnd.state)"
            result += "\n\(prefix)app_state_revision_at_start=\(attempt.appStateAtStart.revision)"
            result += "\n\(prefix)app_state_revision_at_end=\(attempt.appStateAtEnd.revision)"
            result += "\n\(prefix)app_state_changed_at_start_ms=\(milliseconds(attempt.appStateAtStart.changedAt))"
            result += "\n\(prefix)app_state_changed_at_end_ms=\(milliseconds(attempt.appStateAtEnd.changedAt))"
            result += "\n\(prefix)app_state_changed_continuous_ms_at_start=\(attempt.appStateAtStart.changedContinuousTick / 1_000_000)"
            result += "\n\(prefix)app_state_changed_continuous_ms_at_end=\(attempt.appStateAtEnd.changedContinuousTick / 1_000_000)"
            result += "\n\(prefix)transport_result=\(attempt.returnedResponse ? "response_returned" : "error_thrown")"
            if let code = attempt.errorCode { result += "\n\(prefix)error_code=\(code)" }
            result += Self.metricsLog(attempt.metrics, prefix: prefix)
        }
        for (index, attempt) in networkAttempts.enumerated() { result += attempt.log(prefix: "attempt_\(index + 1)_") }
        if let callerContext { result += "\n\(callerContext)" }
        return result
    }

    private static func metricsLog(_ metrics: URLSessionTaskMetrics?, prefix: String) -> String {
        let milliseconds: (Date) -> Int64 = { Int64($0.timeIntervalSince1970 * 1000) }
        guard let metrics else { return "\n\(prefix)task_metrics_available=false" }
        var result = "\n\(prefix)task_metrics_available=true\n\(prefix)transaction_count=\(metrics.transactionMetrics.count)"
        result += "\n\(prefix)task_start_ms=\(milliseconds(metrics.taskInterval.start))"
        result += "\n\(prefix)task_end_ms=\(milliseconds(metrics.taskInterval.end))"
        if let transaction = metrics.transactionMetrics.last {
            if let value = transaction.fetchStartDate { result += "\n\(prefix)metrics_fetch_start_ms=\(milliseconds(value))" }
            if let value = transaction.connectStartDate { result += "\n\(prefix)metrics_connect_start_ms=\(milliseconds(value))" }
            if let value = transaction.connectEndDate { result += "\n\(prefix)metrics_connect_end_ms=\(milliseconds(value))" }
            if let value = transaction.requestStartDate { result += "\n\(prefix)metrics_request_start_ms=\(milliseconds(value))" }
            if let value = transaction.requestEndDate { result += "\n\(prefix)metrics_request_end_ms=\(milliseconds(value))" }
            if let value = transaction.responseStartDate { result += "\n\(prefix)metrics_response_start_ms=\(milliseconds(value))" }
            if let value = transaction.responseEndDate { result += "\n\(prefix)metrics_response_end_ms=\(milliseconds(value))" }
            result += "\n\(prefix)metrics_reused_connection=\(transaction.isReusedConnection)"
        }
        return result
    }
}

/// 通信の値ではなく、操作を扱った後に確認できた影響を渡す。
struct BellDiagnosticObservation {
    enum Impact: String {
        case handled = "handled_transient"
        case featureUnavailable = "feature_unavailable"
        case resultUnconfirmed = "result_unconfirmed"
        case appUnavailable = "app_unavailable"
        case dataLost = "input_or_data_lost"
        case duplicateExecution = "duplicate_execution"
        case recoveryFailed = "recovery_failed"
        case fatalStop = "fatal_stop"

        var severity: String {
            switch self {
            case .handled: "info"
            case .featureUnavailable, .resultUnconfirmed: "warn"
            case .appUnavailable, .dataLost, .duplicateExecution, .recoveryFailed: "high"
            case .fatalStop: "fatal"
            }
        }
    }

    let impact: Impact
    let handling: String
    let recovery: String
    let input: String
    var appDefectObserved = false

    static func read(_ error: Error, retainedData: Bool, automaticRetry: Bool = false) -> Self {
        Self(impact: .featureUnavailable,
             handling: retainedData ? "error_shown_data_retained" : "error_shown_read_unavailable",
             recovery: automaticRetry ? "automatic_retry_in_progress" : "manual_retry_available",
             input: "not_applicable")
    }
    static let write = Self(impact: .resultUnconfirmed, handling: "error_shown_input_retained",
                            recovery: "check_state_before_retry", input: "retained")
    static let secretWrite = Self(impact: .resultUnconfirmed, handling: "error_shown_secret_policy_applied",
                                  recovery: "check_state_before_retry", input: "intentionally_cleared")
    static let startup = Self(impact: .appUnavailable, handling: "error_shown_connection_unavailable",
                              recovery: "manual_retry_available", input: "not_applicable")
    static let reconnecting = Self(impact: .featureUnavailable, handling: "error_shown_reconnecting",
                                   recovery: "automatic_retry_in_progress", input: "not_applicable")
    static let notifications = Self(impact: .featureUnavailable, handling: "notification_error_shown",
                                    recovery: "foreground_registration_available", input: "not_applicable")
    static let notificationDetach = Self(impact: .resultUnconfirmed, handling: "local_notifications_disabled",
                                         recovery: "server_result_unconfirmed", input: "token_retained")
    static let avatarCache = Self(impact: .featureUnavailable, handling: "notification_avatar_cache_not_updated",
                                  recovery: "next_refresh_available", input: "not_applicable")
    static let subscription = Self(impact: .featureUnavailable, handling: "subscription_error_shown",
                                    recovery: "check_or_restore_available", input: "not_applicable")

    var log: String {
        "\ncause_assessment=unconfirmed\nuser_impact=\(impact == .handled ? "none" : impact.rawValue)\napp_handling=\(handling)\ninput_state=\(input)\nrecovery=\(recovery)\napp_defect=\(appDefectObserved ? "observed" : "not_established")\nseverity=\(impact.severity)"
    }
}

final class BellDiagnostics: NSObject, MXMetricManagerSubscriber {
    static let shared = BellDiagnostics()

    private let lock = NSLock()
    /// Runs of "the server is not there" by route, held back while the automatic retry runs.
    private var unreachableRuns: [String: (since: Date, last: Date, filed: Bool)] = [:]
    /// Longer than a server swap (the Body is away for about 90 s or a little more).
    static let unreachableFilingDelay: TimeInterval = 120
    var now: () -> Date = { Date() }
    private let logger = Logger(subsystem: "app.bellteam.bellbot", category: "diagnostics")
    private var serverURL: URL?
    private(set) var sessionToken: String?
    private var started = false
    private var deviceType = ""
    private var appState = "inactive"
    private var appStateChangedAt = Date()
    private var appStateChangedContinuousTick = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
    private var appStateRevision: UInt64 = 0
    private var backgroundEntries: UInt64 = 0
    private let onReport: ((String, String, String, String) -> Void)?
    private var pathMonitor: NWPathMonitor?
    private var pathState = BellPathState<NWPath>()
    var layoutWatch = LayoutWatch.shared
    private var layoutReported = false

    init(onReport: ((String, String, String, String) -> Void)? = nil) {
        self.onReport = onReport
        super.init()
    }

    /// Debug and simulator runs report only to an injected observer, or with the explicit UI-test probe argument.
    static func developmentReportingURL(_ url: URL?, arguments: [String], environment: [String: String], observed: Bool) -> URL? {
        // A unit-test host must not send to the saved production server, even with the probe argument.
        let probe = arguments.contains("-bellbot-preview-reporting") && environment["XCTestConfigurationFilePath"] == nil
        return probe || observed ? url : nil
    }

    deinit { pathMonitor?.cancel() }

    /// Started once and never cancelled while the instance lives: a cancelled NWPathMonitor cannot restart.
    private func startPathObserver() {
        lock.lock(); defer { lock.unlock() }
        guard pathMonitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let interface: String = switch path.status == .satisfied ? path.availableInterfaces.first?.type : nil {
            case .wifi: "wifi"
            case .cellular: "cellular"
            case .wiredEthernet: "wired"
            case .loopback: "loopback"
            case .other: "other"
            default: path.status == .satisfied ? "other" : "none"
            }
            self.lock.lock(); defer { self.lock.unlock() }
            self.pathState.update(path, interface: interface, tick: clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW))
        }
        monitor.start(queue: DispatchQueue.global(qos: .utility))
        pathMonitor = monitor
    }

    func pathSnapshot() -> BellPathSnapshot {
        lock.lock(); defer { lock.unlock() }
        return pathState.snapshot
    }

    @MainActor
    func configure(serverURL: URL?) {
        startPathObserver()
        _ = BellCrashContext.shared
        #if DEBUG || targetEnvironment(simulator)
        // Development runs never reach production: a local simulator crash was filed as a shipped fatal (05541b84).
        let reportingURL = Self.developmentReportingURL(serverURL, arguments: ProcessInfo.processInfo.arguments,
                                                        environment: ProcessInfo.processInfo.environment, observed: onReport != nil)
        let mayRegister = false
        #else
        let reportingURL = serverURL
        let mayRegister = true
        #endif
        lock.lock()
        // The token belongs to one server: a switch drops it so it can never reach another origin (cold start nil->url keeps it).
        if let old = self.serverURL, old != reportingURL { sessionToken = nil }
        self.serverURL = reportingURL
        #if targetEnvironment(macCatalyst)
        deviceType = "Mac"
        #else
        deviceType = UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        #endif
        let shouldStart = !started && mayRegister
        started = started || shouldStart
        lock.unlock()
        if shouldStart, onReport == nil { MXMetricManager.shared.add(self) }
        // 前の起動が固まって終わった時の配置の数値を、次の起動でこの1回だけ送る（MetricKitの配信を待たない）。
        if !layoutReported, reportingURL != nil || onReport != nil {
            layoutReported = true
            if let log = layoutWatch?.recoveredLog {
                send(code: "IOS_HANG", module: "app", version: Self.currentVersion, log: log)
                layoutWatch?.clearRecovered()
            }
        }
    }

    func updateSessionToken(_ token: String?) {
        lock.lock()
        sessionToken = token
        lock.unlock()
    }

    func updateAppState(_ state: String) {
        lock.lock()
        if appState != state {
            appState = state
            appStateChangedAt = Date()
            appStateChangedContinuousTick = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
            appStateRevision += 1
            if state == "background" { backgroundEntries += 1 }
        }
        lock.unlock()
    }

    func requestStartAppState() -> String {
        requestAppStateSnapshot().state
    }

    func requestAppStateSnapshot() -> BellAppStateSnapshot {
        lock.lock(); defer { lock.unlock() }
        return BellAppStateSnapshot(state: appState, changedAt: appStateChangedAt,
                                    changedContinuousTick: appStateChangedContinuousTick,
                                    revision: appStateRevision, backgroundEntries: backgroundEntries)
    }

    func report(_ error: Error, path: String, method: String?, observation: BellDiagnosticObservation,
                elapsedMilliseconds: Int? = nil, diagnosticContext: String? = nil) {
        // 通知APIの失敗はBellNotificationsがstage付きで1回記録する。
        if path == "/api/notifications" || path.hasPrefix("/api/notifications/") { return }
        if Self.isExpectedCancellation(error) || Self.isSuspendedTimeout(error) { return }
        let code: String
        if let urlError = error as? URLError {
            code = urlError.code == .timedOut ? "IOS_NETWORK_TIMEOUT" : "IOS_NETWORK_FAILURE"
        } else if case BellAPIError.httpStatus(let status, _, _) = error, status >= 500 {
            code = "IOS_HTTP_5XX"
        } else if error is DecodingError || Self.isInvalidResponse(error) {
            code = "IOS_RESPONSE_INVALID"
        } else if case BellAPIError.backgroundSendExpired = error {
            code = "IOS_NETWORK_TIMEOUT"
        } else if case BellAPIError.backgroundSendUnavailable = error {
            code = "IOS_NETWORK_FAILURE"
        } else {
            return
        }
        let trace = BellRequestTrace.from(error)
        if observation.recovery == "automatic_retry_in_progress", Self.isServerNotThere(error),
           holdsBack(route: trace?.route ?? path) { return }
        let module = Self.module(for: trace?.route ?? path)
        send(code: code, module: module, version: Self.currentVersion, severity: observation.impact.severity,
             log: Self.errorLog(error, module: module) + (method.map { "\nhttp_method=\($0)" } ?? "")
                + (trace?.log ?? "")
                + (diagnosticContext.map { "\n\($0)" } ?? "")
                + Self.requestContextLog(error: error, route: trace?.route ?? "unknown",
                                         method: trace?.method ?? method ?? "unknown", hasRequestTrace: trace != nil)
                + observation.log + contextLog(elapsedMilliseconds))
    }

    /// A broken connection, or the gateway answering that the server behind it is not there (a swap).
    static func isServerNotThere(_ error: Error) -> Bool {
        if case BellAPIError.httpStatus(503, "GATEWAY_UPSTREAM_UNAVAILABLE", _) = error { return true }
        return isBrokenOnTheWay(error)
    }

    /// The server answered this route: its run of failures is over.
    func answered(route: String) {
        lock.lock(); unreachableRuns[route] = nil; lock.unlock()
    }

    /// True until the failures of a route have lasted long enough, and again once they are filed. A gap no retry leaves starts a new run.
    private func holdsBack(route: String) -> Bool {
        let time = now()
        lock.lock(); defer { lock.unlock() }
        var run = unreachableRuns[route] ?? (time, time, false)
        if time.timeIntervalSince(run.last) > 60 { run = (time, time, false) }
        run.last = time
        let file = !run.filed && time.timeIntervalSince(run.since) >= Self.unreachableFilingDelay
        if file { run.filed = true }
        unreachableRuns[route] = run
        return !file
    }

    /// 通知登録の失敗。stage は失敗した段（server_status・authorization・apns_token・register_device・unregister・avatar_cache）。
    func reportPush(_ error: Error, stage: String, observation: BellDiagnosticObservation = .notifications, elapsedMilliseconds: Int? = nil) {
        if Self.isExpectedCancellation(error) { return }
        let nsError = error as NSError
        send(code: "IOS_PUSH_FAILED", module: "notifications", version: Self.currentVersion, severity: observation.impact.severity,
             log: "stage=\(stage)\nnotification_error_domain=\(nsError.domain)\nnotification_error_code=\(nsError.code)"
                + (BellRequestTrace.from(error)?.log ?? "")
                + observation.log + contextLog(elapsedMilliseconds))
    }

    static func elapsedMilliseconds(since started: UInt64) -> Int {
        Int((DispatchTime.now().uptimeNanoseconds - started) / 1_000_000)
    }

    private func contextLog(_ elapsedMilliseconds: Int?) -> String {
        lock.lock()
        let kind = deviceType
        let state = appState
        let origin = serverURL
        lock.unlock()
        var result = "\ndevice_type=\(kind)\napp_state=\(state)"
        if let host = origin?.host { result += "\nconnection_route=\(ServerOrigin.isLocalHost(host) ? "LAN" : "public")" }
        if let elapsedMilliseconds { result += "\nrequest_elapsed_ms=\(elapsedMilliseconds)" }
        return result
    }

    /// The connection broke before the server answered. A `timedOut` that used up the request's own timer is not one.
    static func isBrokenOnTheWay(_ error: Error) -> Bool {
        guard let code = (error as? URLError)?.code else { return false }
        if code == .timedOut {
            guard let trace = BellRequestTrace.from(error), let attempt = trace.attemptDetails.last,
                  let limit = [trace.requestTimeoutMs, trace.sessionTimeoutMs].compactMap({ $0 }).min() else { return false }
            return attempt.elapsedMonotonicMs < limit
        }
        return [.networkConnectionLost, .notConnectedToInternet, .cannotConnectToHost, .cannotFindHost,
                .dnsLookupFailed, .dataNotAllowed, .internationalRoamingOff, .callIsActive].contains(code)
    }

    /// OSが端末・回線の状態を示した値。これだけでは修理担当や重大度を決めない。
    static func isDeviceState(_ error: URLError) -> Bool {
        [.cancelled, .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff, .callIsActive].contains(error.code)
    }

    /// iPhone・iPadで、裏で始まったか要求の途中に裏へ回り、OSに止められている間に時間切れ・接続切断・-1009（復帰直後で回線が未起床）になった要求。
    /// 60秒の計時は止まっている間も進み、戻った時にまとめて切れる。止めている間にOSが接続を閉じれば接続切断になる。戻った直後に取り消される要求もある（fe1024fb）。
    /// 通信や利用者への影響ではないので報告しない。
    /// 前面へ戻った時の再取得（`AppStore.sceneChanged`）が読み直す。Macは裏に回っても止められないので対象外。
    static func isSuspendedTimeout(_ error: Error) -> Bool {
        #if targetEnvironment(macCatalyst)
        return false
        #else
        guard let code = (error as? URLError)?.code, [.timedOut, .networkConnectionLost, .cancelled, .notConnectedToInternet].contains(code),
              let attempt = BellRequestTrace.from(error)?.attemptDetails.last else { return false }
        return attempt.appStateAtStart.state == "background"
            || attempt.appStateAtEnd.backgroundEntries > attempt.appStateAtStart.backgroundEntries
        #endif
    }

    static func isExpectedCancellation(_ error: Error) -> Bool {
        error is CancellationError || ((error as? URLError)?.code == .cancelled && Task.isCancelled)
    }

    func didReceive(_ payloads: [MXDiagnosticPayload]) {
        for payload in payloads {
            for diagnostic in payload.hangDiagnostics ?? [] where !Self.isDevelopmentStack(json: diagnostic.callStackTree.jsonRepresentation()) {
                let duration = diagnostic.hangDuration.converted(to: .seconds).value
                send(code: "IOS_HANG", module: "app", version: diagnostic.applicationVersion,
                     log: "hang_duration_seconds=\(duration)\n\(Self.metaLog(diagnostic.metaData))\n\(Self.stackLog(diagnostic.callStackTree))")
            }
            for diagnostic in payload.crashDiagnostics ?? [] where !Self.isDevelopmentStack(json: diagnostic.callStackTree.jsonRepresentation()) {
                send(code: "IOS_CRASH", module: "app", version: diagnostic.applicationVersion,
                     log: Self.crashLog(diagnostic) + "\n" + Self.contextLog(diagnostic.metaData) + "\n" + Self.stackLog(diagnostic.callStackTree))
            }
        }
    }

    /// macOS metrickitd delivers by bundle ID across the host, so an Xcode Previews / Simulator crash reaches the TestFlight app (05541b84).
    /// MXCallStackTree frames carry only binaryName basenames, no paths.
    static func isDevelopmentStack(json data: Data) -> Bool {
        let json = String(decoding: data, as: UTF8.self)
        return ["libPlaygrounds", "PreviewsFoundationOS", "dyld_sim", "XCTestCore", "libXCTestBundleInject", ".debug.dylib"].contains { json.contains($0) }
    }

    /// The bearer goes only to the configured origin's /api/diagnostics; a redirect is refused by SecretRedirectDelegate.
    static func request(baseURL: URL, token: String?) -> URLRequest {
        var request = URLRequest(url: baseURL.appending(path: "/api/diagnostics"))
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    private func send(code: String, module: String, version: String, severity: String? = nil, log: String) {
        if let onReport { onReport(code, module, version, log); return }
        lock.lock()
        let baseURL = serverURL
        let token = sessionToken
        lock.unlock()
        guard let baseURL else { return }
        Task {
            do {
                var request = Self.request(baseURL: baseURL, token: token)
                let url = request.url!
                var payload: [String: Any] = [
                    "code": code, "module": module, "app_version": version,
                    "diagnostic_log": log
                ]
                if let severity { payload["severity"] = severity }
                request.httpBody = try JSONSerialization.data(withJSONObject: payload)
                if let cookies = HTTPCookieStorage.shared.cookies(for: url), !cookies.isEmpty {
                    request.setValue(HTTPCookie.requestHeaderFields(with: cookies)["Cookie"], forHTTPHeaderField: "Cookie")
                }
                let (_, response) = try await URLSession.shared.data(for: request, delegate: SecretRedirectDelegate())
                guard let http = response as? HTTPURLResponse, http.statusCode == 202 else {
                    logger.error("診断の送信に失敗: 応答が不正")
                    return
                }
            } catch {
                logger.error("診断の送信に失敗: \(String(describing: type(of: error)), privacy: .public)")
            }
        }
    }

    private static func isInvalidResponse(_ error: Error) -> Bool {
        if case BellAPIError.invalidResponse = error { return true }
        return error is ScheduleListIncomplete
    }

    static func errorLog(_ error: Error, module: String) -> String {
        if let urlError = error as? URLError {
            return "module=\(module)\nerror_domain=NSURLErrorDomain\nerror_code=\(urlError.errorCode)"
        }
        if case BellAPIError.httpStatus(let status, _, let trace) = error {
            return "module=\(module)\nhttp_status=\(status)" + (trace?.serverErrorCode.map { "\nhttp_error_code=\($0)" } ?? "")
        }
        if let decoding = error as? DecodingError {
            let kind: String
            switch decoding {
            case .typeMismatch: kind = "typeMismatch"
            case .valueNotFound: kind = "valueNotFound"
            case .keyNotFound: kind = "keyNotFound"
            case .dataCorrupted: kind = "dataCorrupted"
            @unknown default: kind = "unknown"
            }
            return "module=\(module)\nerror_type=DecodingError.\(kind)" + decoding.diagnosticLog
        }
        return "module=\(module)\nerror_type=InvalidResponse"
    }

    /// 要求についてコードから分かる目的と、実際に観測した失敗を別の根拠で記録する。
    private static func requestContextLog(error: Error, route: String, method: String, hasRequestTrace: Bool) -> String {
        let operation: String
        let expected: String
        switch (method, route) {
        case ("GET", "/api/events"):
            (operation, expected) = ("event_stream_connect", "sse_stream_connected")
        case ("GET", "/api/bots"):
            (operation, expected) = ("member_list_read", "member_list_loaded")
        case ("GET", "/api/session"):
            (operation, expected) = ("session_check", "session_confirmed")
        case ("GET", "/api/subscription"):
            (operation, expected) = ("subscription_status_read", "subscription_status_loaded")
        case ("GET", let path) where path == "/api/settings" || path.hasPrefix("/api/settings/"):
            (operation, expected) = ("settings_read", "settings_loaded")
        case ("GET", let path) where path.hasSuffix("/schedules"):
            (operation, expected) = ("schedule_read", "schedule_entries_loaded")
        case ("GET", let path) where path.hasSuffix("/messages"):
            (operation, expected) = ("conversation_read", "messages_loaded")
        case ("POST", let path) where path.hasSuffix("/messages"):
            (operation, expected) = ("message_send", "send_result_returned")
        case ("PATCH", let path) where path.hasPrefix("/api/bots/") && path.split(separator: "/").count == 3:
            (operation, expected) = ("member_save", "save_acknowledged")
        default:
            (operation, expected) = ("unknown", "successful_response")
        }

        let actual: String
        let resultBasis: String
        if case BellAPIError.httpStatus(let status, _, _) = error {
            actual = "http_\(status)"
            resultBasis = "request_observation"
        } else if let urlError = error as? URLError {
            switch urlError.code {
            case .timedOut: actual = "network_timeout"
            case .networkConnectionLost: actual = "connection_lost"
            default: actual = "network_failure"
            }
            resultBasis = "request_observation"
        } else if case BellAPIError.backgroundSendExpired = error {
            actual = "background_send_expired"
            resultBasis = "code_classification"
        } else if case BellAPIError.backgroundSendUnavailable = error {
            actual = "background_send_unavailable"
            resultBasis = "code_classification"
        } else {
            actual = "response_invalid"
            resultBasis = "code_classification"
        }
        return "\nscope=\(hasRequestTrace ? "app_request" : "app_operation")\noperation=\(operation)\ntrigger=unknown"
            + "\nexpected_result=\(expected)\nactual_result=\(actual)"
            + "\nexpectation_basis=code_contract\nresult_basis=\(resultBasis)"
            + "\nhandling_basis=code_classification\nscreen_observation=not_observed"
    }

    /// Kind and origin of a crash go before the stack so the server's cut of a long stack never drops them
    /// (a watchdog kill, a real crash and a test-host crash look alike from the stack alone).
    static func crashLog(_ diagnostic: MXCrashDiagnostic) -> String {
        crashFields(terminationReason: diagnostic.terminationReason, exceptionType: diagnostic.exceptionType,
                    exceptionCode: diagnostic.exceptionCode, signal: diagnostic.signal)
            + "\n" + metaLog(diagnostic.metaData)
    }

    static func crashFields(terminationReason: String?, exceptionType: NSNumber?, exceptionCode: NSNumber?,
                            signal: NSNumber?) -> String {
        let reason = terminationReason.map { String($0.replacingOccurrences(of: "\n", with: " ").prefix(600)) }
        return "termination_reason=\(reason ?? "none")\nexception_type=\(exceptionType.map { "\($0)" } ?? "none")"
            + "\nexception_code=\(exceptionCode.map { "\($0)" } ?? "none")\nsignal=\(signal.map { "\($0)" } ?? "none")"
    }

    private static func contextLog(_ meta: MXMetaData) -> String {
        guard #available(iOS 17.0, macCatalyst 17.0, *), let context = BellCrashContext.shared else { return BellCrashContext.text() }
        return context.lines(pid: Int32(meta.pid), build: meta.applicationBuildVersion)
    }

    static func metaLog(_ meta: MXMetaData) -> String {
        "app_build=\(meta.applicationBuildVersion)\ntestflight=\(meta.isTestFlightApp)"
            + "\nos_version=\(meta.osVersion)\ndevice_type=\(meta.deviceType)"
    }

    private static func stackLog(_ tree: MXCallStackTree) -> String { stackLog(json: tree.jsonRepresentation()) }

    /// One line per frame, attributed thread first: the pretty JSON spent the whole 24 KB on one thread (IOS_CRASH 05541b84, build 271: no lock holder, no other thread).
    static func stackLog(json data: Data) -> String {
        guard let stacks = ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])?["callStacks"] as? [[String: Any]] else {
            return "call_stacks=unreadable\n" + String(decoding: data.prefix(2_000), as: UTF8.self)
        }
        func frames(_ list: [[String: Any]], depth: Int) -> [String] {
            list.flatMap { frame -> [String] in
                let uuid = frame["binaryUUID"] as? String ?? "?"
                let offset = (frame["offsetIntoBinaryTextSegment"] as? NSNumber)?.stringValue ?? "?"
                let samples = (frame["sampleCount"] as? NSNumber)?.stringValue ?? "1"
                return ["\(depth) \(uuid)+\(offset) x\(samples)"] + frames(frame["subFrames"] as? [[String: Any]] ?? [], depth: depth + 1)
            }
        }
        let threads = stacks.enumerated().map { ($0.offset, $0.element["threadAttributed"] as? Bool == true, frames($0.element["callStackRootFrames"] as? [[String: Any]] ?? [], depth: 0)) }
        let text = (threads.filter { $0.1 } + threads.filter { !$0.1 })
            .map { "thread \($0.0)\($0.1 ? " attributed" : "")\n" + $0.2.joined(separator: "\n") }.joined(separator: "\n")
        let head = String(decoding: Array(text.utf8.prefix(24_000)), as: UTF8.self)
        return "call_stacks=\n\(head)\(text.utf8.count > 24_000 ? "\n[truncated]" : "")"
    }

    private static var currentVersion: String {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "unknown"
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "unknown"
        return "\(version)(\(build))"
    }

    private static func module(for path: String) -> String {
        if path == "/api/events" { return "events" }
        if path == "/api/session" { return "session" }
        if path == "/api/setup" || path == "/api/harness-auth" || path == "/api/harness-auth/:id" { return "session" }
        if path == "/api/goals" { return "bots" }
        if path == "/api/ai-control" { return "settings" }
        if path == "/api/settings" || path.hasPrefix("/api/settings/")
            || path == "/api/models" || path == "/api/subscription" { return "settings" }
        if path == "/api/user-rules" { return "owner" }
        if path == "/api/notifications" { return "notifications" }
        if path.contains("/schedules") { return "schedules" }
        if path.contains("/message-images/") { return "image" }
        if path.contains("/messages") || path.contains("/screen") { return "conversation" }
        if path.contains("/queue") { return "queue" }
        if path.contains("/bots") { return "bots" }
        if path.contains("/rooms") { return "rooms" }
        if path.contains("/owner") { return "owner" }
        return "app"
    }
}
