import Foundation
import CoreFoundation
import Darwin
#if DEBUG
import OSLog
#endif

enum BellAPIError: LocalizedError {
    static func isAuthenticationError(_ error: Error) -> Bool {
        guard let apiError = error as? BellAPIError else { return false }
        switch apiError {
        case .accessLoginRequired, .unauthorized: return true
        default: return false
        }
    }
    case notConfigured
    case unauthorized
    case accessLoginRequired
    case invalidResponse
    case backgroundSendUnavailable
    case backgroundSendExpired
    case server(String)
    case httpStatus(Int, String?, BellRequestTrace? = nil)

    static func operationResultUnconfirmed(_ error: Error) -> Bool {
        error is URLError || error is DecodingError || (error as? BellAPIError).map({
            switch $0 {
            case .invalidResponse, .backgroundSendExpired: true
            case .httpStatus(let status, _, _) where status >= 500: true
            default: false
            }
        }) == true
    }

    static func operationFailureMessage(_ error: Error) -> String {
        if operationResultUnconfirmed(error) {
            return String(localized: "操作の結果を確認できませんでした。再操作する前に、現在の状態を更新して確認してください。\n\(error.localizedDescription)")
        }
        return error.localizedDescription
    }

    var errorDescription: String? {
        switch self {
        case .notConfigured: String(localized: "接続先を設定してください。")
        case .accessLoginRequired: String(localized: "Cloudflare Accessへログインしてください。")
        case .unauthorized: String(localized: "認証が切れました。もう一度ログインしてください。")
        case .invalidResponse: String(localized: "BellTeamからの応答を読み取れませんでした。")
        case .backgroundSendUnavailable: String(localized: "送信に必要な実行時間を確保できませんでした。アプリを前面に戻して送信してください。")
        case .backgroundSendExpired: String(localized: "背景で送信を確認できる時間が終了しました。送信済みの場合があるため、会話を確認してください。")
        case .server(let message): "BellTeam: \(message)"
        case .httpStatus(423, "AI_GLOBAL_PAUSED", _): String(localized: "BellTeamは全体停止中です。設定でOFFにしてから操作してください。")
        case .httpStatus(let status, let message, _):
            if let message, message.wholeMatch(of: /[A-Z0-9_]+/) == nil { "BellTeam: \(message)" } else { Self.guidance(status) }
        }
    }

    /// サーバーが固定の符号だけを返した時の利用者向けの文。符号そのものは診断に残し、画面には出さない。
    static func guidance(_ status: Int) -> String {
        switch status {
        case 503: String(localized: "BellTeamが一時的に受付を止めています。少し待つと自動で読み直します。")
        case 500...: String(localized: "BellTeamで問題が起きています。時間をおいてもう一度お試しください。")
        case 404: String(localized: "対象が見つかりませんでした。")
        case 409: String(localized: "状態が変わりました。読み直してからもう一度お試しください。")
        default: String(localized: "BellTeamがこの操作を受け付けませんでした。")
        }
    }
}

enum BellEventTopic: String, CaseIterable, Sendable {
    case timeline, queue, bots, rooms, owner, settings, requests, questions, aiControl = "ai-control", setup, schedules, updates, seatApprovals = "seat_approvals", jobTitles = "job-titles"
}

struct BrowserSessionOpened: Sendable, Equatable, Identifiable {
    let id = UUID()
    let ownerBotId: String?
    let previousCount: Int
    let activeCount: Int
    /// The Bot's first browser session: the only moment the app opens the workspace by itself.
    var isFirst: Bool { previousCount == 0 && activeCount == 1 }
}

struct BellEvent: Sendable {
    enum Scope: Sendable {
        case all
        case targeted(topics: Set<BellEventTopic>, botIDs: Set<String>, roomIDs: Set<String>)
    }

    let type: String?
    let scope: Scope
    /// browser_session_opened only: a Bot's first browser session just opened.
    var browserOpened: BrowserSessionOpened?

    init(payload: [String: Any], eventName: String?) {
        if let rawType = payload["type"], !(rawType is String) {
            type = nil
            scope = .all
            return
        }
        type = payload["type"] as? String ?? eventName
        if type == "browser_session_opened" {
            browserOpened = BrowserSessionOpened(ownerBotId: payload["ownerBotId"] as? String,
                                                 previousCount: (payload["previousCountForBot"] as? Int) ?? -1,
                                                 activeCount: (payload["activeCountForBot"] as? Int) ?? -1)
        }
        guard type == "messages", let rawAll = payload["all"] as? NSNumber,
              CFGetTypeID(rawAll) == CFBooleanGetTypeID(), !rawAll.boolValue,
              let rawTopics = payload["topics"] as? [String], !rawTopics.isEmpty,
              let rawBotIDs = payload["botIds"] as? [String],
              let rawRoomIDs = payload["roomIds"] as? [String],
              rawBotIDs.allSatisfy({ !$0.isEmpty }), rawRoomIDs.allSatisfy({ !$0.isEmpty }) else {
            scope = .all
            return
        }
        let topics = Set(rawTopics.compactMap(BellEventTopic.init(rawValue:)))
        guard topics.count == Set(rawTopics).count,
              (topics.isDisjoint(with: [.timeline, .queue, .requests, .questions, .schedules])
               || !rawBotIDs.isEmpty || !rawRoomIDs.isEmpty) else {
            scope = .all
            return
        }
        scope = .targeted(topics: topics, botIDs: Set(rawBotIDs), roomIDs: Set(rawRoomIDs))
    }
}

final class BellAPI {
    var baseURL: URL?
    /// Last body and ETag of the conditional reads. A hit needs the same URL and token, so a sign-out or a server change never reuses one.
    private var conditionalReads: [URL: (token: String?, etag: String, body: Data)] = [:]
    /// Message pages among them, oldest first: at most 4 are kept. The member and room lists always stay.
    private var conditionalPages: [URL] = []
    private let conditionalLock = NSLock()
    /// サーバーのセッショントークン（app-sessions.md）。あれば全要求に`Authorization: Bearer`で付ける。
    var sessionToken: String? {
        didSet { diagnostics.updateSessionToken(sessionToken) }
    }
    // 背景で止まった端末の死んだ接続を前面復帰時に捨てるため、flush できる専用セッションを持つ。
    private let session: URLSession
    let diagnostics: BellDiagnostics
    let cookieStorage: HTTPCookieStorage
    private let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }()

    init(baseURL: URL?, session: URLSession = URLSession(configuration: .default, delegate: BearerRedirectGuard(), delegateQueue: nil), diagnostics: BellDiagnostics = .shared, cookieStorage: HTTPCookieStorage = .shared) {
        self.baseURL = baseURL
        self.session = session
        self.diagnostics = diagnostics
        self.cookieStorage = cookieStorage
    }

    /// 以後の要求を新しいTCP接続にする。`flush`は Cookie・認証情報を保持する（`reset`は共有の`HTTPCookieStorage`ごと
    /// 消し、Cloudflare Accessの`CF_Authorization`を失う）。
    func resetConnections() async { await session.flush() }

    /// nil cancels the request.
    func finishSecretRequest(id: String, submission: SecretSubmission?) async throws -> SecretRequestResponse {
        let action = submission == nil ? "cancel" : "submit"
        let path = "/api/secret-requests/\(id)/\(action)"
        guard let baseURL, ServerOrigin.url(baseURL.absoluteString) != nil else { throw BellAPIError.notConfigured }
        var request = try request(path: path, method: "POST")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpBody = try JSONSerialization.data(withJSONObject: submission?.body ?? [:])
        let session = makeProtectedSession()
        defer { session.invalidateAndCancel() }
        let responseData: Data
        let startedAt = Date(), startedState = diagnostics.requestStartAppState()
        do {
            let (data, response) = try await session.data(for: request)
            do { try validate(response, data: data) }
            catch { throw traced(error, with: protectedTrace(path: path, method: "POST", startedAt: startedAt,
                                                             appState: startedState, response: response), body: data) }
            responseData = data
        } catch { try Task.checkCancellation(); throw error }
        return try decode(SecretRequestResponse.self, from: responseData, path: path, method: "POST")
    }

    /// SSH Key items the connected 1Password can read, for a pending terminal.ssh request. Owner only; 404 on an older body.
    func onePasswordKeys(requestId: String) async throws -> [OnePasswordKey] {
        let response: OnePasswordKeysResponse = try await get("/api/secret-requests/\(requestId)/onepassword-items")
        return response.items
    }

    func updateSetting(id: String, body: FeatureSettingUpdate) async throws -> FeatureSettingResponse {
        try await protectedJSON(path: "/api/settings/\(id)", method: "PATCH", body: body)
    }

    func updateBackgroundAgent(_ body: BackgroundAgentUpdate) async throws -> BackgroundAgentResponse {
        try await protectedJSON(path: "/api/settings/backgroundAgent", method: "PATCH", body: body)
    }

    func routingSettings() async throws -> RoutingSettings {
        let response: RoutingSettingsResponse = try await get(RoutingSettings.path)
        return response.routing
    }

    func updateRoutingSettings(_ body: RoutingSettingsUpdate) async throws -> RoutingSettingsUpdateResponse {
        try await protectedJSON(path: RoutingSettings.path, method: "PATCH", body: body)
    }

    func memoryBudget() async throws -> MemoryBudgetRecord {
        let response: MemoryBudgetResponse = try await get(MemoryBudgetRecord.path)
        return response.memoryBudget
    }

    func updateMemoryBudget(_ body: MemoryBudgetUpdate) async throws -> MemoryBudgetRecord {
        let response: MemoryBudgetResponse = try await protectedJSON(path: MemoryBudgetRecord.path, method: "PATCH", body: body)
        return response.memoryBudget
    }

    func containerMemory() async throws -> ContainerMemoryInfo {
        let response: ContainerMemoryInfoResponse = try await get(ContainerMemoryInfo.path)
        return response.container
    }

    /// 非冪等。自動で再送しない（失敗したら呼び出し側が現在の状態を読み直す）。
    func applyContainerMemory(_ body: ContainerMemoryApply) async throws -> ContainerMemoryOperation {
        let response: ContainerMemoryOperationResponse = try await protectedJSON(
            path: MemoryBudgetRecord.path + "/apply-container", method: "POST", body: body)
        return response.operation
    }

    func containerMemoryOperation(_ requestId: String) async throws -> ContainerMemoryOperation {
        let response: ContainerMemoryOperationResponse = try await get(
            MemoryBudgetRecord.path + "/apply-container/\(requestId)")
        return response.operation
    }

    func rateLimitFallback() async throws -> RateLimitFallbackRecord {
        let response: RateLimitFallbackResponse = try await get(RateLimitFallbackRecord.path)
        return response.rateLimitFallback
    }

    func updateRateLimitFallback(_ update: RateLimitFallbackUpdate) async throws -> RateLimitFallbackRecord {
        let response: RateLimitFallbackResponse = try await protectedJSON(
            path: RateLimitFallbackRecord.path, method: "PATCH", body: update
        )
        return response.rateLimitFallback
    }

    func resetAccountLimits(_ reset: AccountLimitResetRequest) async throws -> AccountLimitResetResult {
        let result: AccountLimitResetResult = try await protectedJSON(
            path: "/api/accounts/\(reset.harness)/\(reset.slot)/limits/reset?limitScopes=exact", method: "POST", body: reset
        )
        guard result.slot == reset.slot else { throw BellAPIError.invalidResponse }
        return result
    }

    func submitAuthenticationInput(_ body: some Encodable) async throws -> SetupResponse {
        try await protectedJSON(path: "/api/setup/auth/input", method: "POST", body: body)
    }

    func submitHarnessAuthenticationInput(harness: String, slot: String? = nil, terminalId: String? = nil, body: some Encodable) async throws -> HarnessAuthenticationResponse {
        try await protectedJSON(path: "/api/harness-auth/\(harness)/input" + HarnessAuthenticationFlow.query(slot: slot, terminalId: terminalId), method: "POST", body: body)
    }

    private func protectedJSON<Body: Encodable, Response: Decodable>(path: String, method: String, body: Body) async throws -> Response {
        guard let baseURL, ServerOrigin.url(baseURL.absoluteString) != nil else { throw BellAPIError.notConfigured }
        var request = try request(path: path, method: method)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpBody = try JSONEncoder().encode(body)
        let session = makeProtectedSession()
        defer { session.invalidateAndCancel() }
        let responseData: Data
        let startedAt = Date(), startedState = diagnostics.requestStartAppState()
        do {
            let (data, response) = try await session.data(for: request)
            do { try validate(response, data: data) }
            catch { throw traced(error, with: protectedTrace(path: path, method: method, startedAt: startedAt,
                                                             appState: startedState, response: response), body: data) }
            responseData = data
        } catch { try Task.checkCancellation(); throw error }
        return try decode(Response.self, from: responseData, path: path, method: method)
    }

    /// 保護セッションの失敗に添える最小の記録。計測値は持たず、応答の診断参照だけを読む。
    private func protectedTrace(path: String, method: String, startedAt: Date, appState: String,
                                response: URLResponse) -> BellRequestTrace {
        BellRequestTrace(route: BellRequestTrace.route(for: path), method: method, startedAt: startedAt,
                         failedAt: Date(), appStateAtStart: appState, attempts: 1, metrics: nil,
                         serverDiagnostic: BellRequestTrace.serverDiagnostic(from: response))
    }

    private func makeProtectedSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.protocolClasses = session.configuration.protocolClasses
        return URLSession(configuration: configuration, delegate: SecretRedirectDelegate(), delegateQueue: nil)
    }

    /// `conditional`: send back the kept ETag; a 304 answers with the kept body.
    func get<T: Decodable>(_ path: String, callerContext: String? = nil, timeout: TimeInterval? = nil, conditional: Bool = false) async throws -> T {
        let (body, status) = try await dataWithStatus(path: path, method: "GET", callerContext: callerContext, timeout: timeout,
                                                      conditional: conditional)
        return try decode(T.self, from: body, path: path, method: "GET", status: status)
    }

    func post<Body: Encodable, T: Decodable>(_ path: String, body: Body, timeout: TimeInterval? = nil) async throws -> T {
        let payload = try JSONEncoder().encode(body)
        return try decode(T.self, from: try await data(path: path, method: "POST", body: payload, timeout: timeout), path: path, method: "POST")
    }

    @MainActor
    func sendMessage(_ path: String, body: SendMessageBody) async throws -> MessageSendAcknowledgement {
        try await BackgroundMessageSend().run {
            let acknowledgement: MessageSendAcknowledgement = try await self.post(path, body: body)
            return acknowledgement
        }
    }

    func patch<Body: Encodable, T: Decodable>(_ path: String, body: Body) async throws -> T {
        let payload = try JSONEncoder().encode(body)
        return try decode(T.self, from: try await data(path: path, method: "PATCH", body: payload), path: path, method: "PATCH")
    }

    func put<Body: Encodable, T: Decodable>(_ path: String, body: Body) async throws -> T {
        let payload = try JSONEncoder().encode(body)
        return try decode(T.self, from: try await data(path: path, method: "PUT", body: payload), path: path, method: "PUT")
    }

    func delete(_ path: String) async throws {
        _ = try await data(path: path, method: "DELETE")
    }

    func stopBot(_ id: String) async throws -> BotStopOutcome {
        let path = "/api/bots/\(id)/stop"
        let (body, status) = try await dataWithStatus(path: path, method: "POST")
        let result = try decode(BotStopResponse.self, from: body, path: path, method: "POST")
        guard let outcome = result.outcome(httpStatus: status, expectedBotId: id) else { throw BellAPIError.invalidResponse }
        return outcome
    }

    func exportConversation(_ path: String) async throws -> Data {
        try await data(path: path, method: "GET")
    }

    func image(_ path: String) async throws -> Data {
        try await imageResponse(path).data
    }

    func avatar(_ path: String) async throws -> String {
        do {
            let result = try await imageResponse(path)
            return "data:\(result.mimeType);base64,\(result.data.base64EncodedString())"
        } catch BellAPIError.httpStatus(404, "AVATAR_NOT_FOUND", _) {
            return ""
        }
    }

    private func imageResponse(_ path: String) async throws -> (data: Data, mimeType: String) {
        do {
            let (data, response, trace) = try await load(request(path: path, method: "GET"))
            do { try validate(response, data: data) }
            catch { throw traced(error, with: trace, body: data) }
            guard let mime = (response as? HTTPURLResponse)?.mimeType, mime.hasPrefix("image/") else {
                throw BellAPIError.invalidResponse
            }
            return (data, mime)
        } catch {
            try Task.checkCancellation()
            throw error
        }
    }

    /// 任意のSSE経路を読む。改行ごとにonActivity（無通信の判定用、keepaliveのコメント行も含む）、イベントごとにonEvent(名前, JSON)。
    func eventStream(path: String, onActivity: @escaping () -> Void,
                     onEvent: @escaping (String?, Data) async throws -> Void) async throws {
        var request = try request(path: path, method: "GET")
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.timeoutInterval = .infinity
        let (bytes, response) = try await session.bytes(for: request)
        try validate(response)
        guard (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Type")?.hasPrefix("text/event-stream") == true else {
            throw BellAPIError.invalidResponse
        }
        var parser = SSEParser()
        for try await byte in bytes {
            if byte == 10 { onActivity() }
            if let payload = try parser.feed(byte) {
                try await onEvent(parser.lastEventName, try JSONSerialization.data(withJSONObject: payload))
            }
        }
    }

    func events(_ onEvent: @escaping (BellEvent) async throws -> Void) async throws {
        let startedAt = Date()
        let startedState = diagnostics.requestStartAppState()
        let metrics = BellTaskMetricsCollector()
        let startedPath = diagnostics.pathSnapshot()
        do {
            var request = try request(path: "/api/events", method: "GET")
            request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
            let (bytes, response) = try await session.bytes(for: request, delegate: metrics)
            // The code in a 503 body says whether the server is only away.
            var refusal = Data()
            if (response as? HTTPURLResponse)?.statusCode == 503 {
                for try await byte in bytes where refusal.count < 4096 { refusal.append(byte) }
            }
            try validate(response, data: refusal)
            guard (response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Type")?.hasPrefix("text/event-stream") == true else {
                throw BellAPIError.invalidResponse
            }
            diagnostics.answered(route: "/api/events")
            var parser = SSEParser()
            for try await byte in bytes {
                if let payload = try parser.feed(byte) {
                    try await onEvent(BellEvent(payload: payload, eventName: parser.lastEventName))
                }
            }
        } catch {
            // 表示・再接続・停止を扱うAppStoreが、影響を確認して報告する。
            throw traced(error, with: BellRequestTrace(route: "/api/events", method: "GET",
                startedAt: startedAt, failedAt: Date(), appStateAtStart: startedState,
                attempts: 1, metrics: metrics.snapshot(), networkAttempts: [BellNetworkAttempt(metrics: metrics.snapshot(),
                    error: error, pathAtStart: startedPath, pathAtEnd: diagnostics.pathSnapshot(),
                    endedTick: clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW))]))
        }
    }

    private func data(path: String, method: String, body: Data? = nil,
                      callerContext: String? = nil, timeout: TimeInterval? = nil) async throws -> Data {
        try await dataWithStatus(path: path, method: method, body: body, callerContext: callerContext, timeout: timeout).0
    }

    private func dataWithStatus(path: String, method: String, body: Data? = nil,
                                callerContext: String? = nil, timeout: TimeInterval? = nil,
                                conditional: Bool = false) async throws -> (Data, Int) {
        do {
            var request = try request(path: path, method: method)
            if let timeout { request.timeoutInterval = timeout }
            if let body {
                request.httpBody = body
                request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            }
            var kept: (token: String?, etag: String, body: Data)?
            if conditional, let url = request.url {
                kept = conditionalLock.withLock { conditionalReads[url] }
                if kept?.token != sessionToken { kept = nil }
                // URLSession's own cache would swallow the 304.
                request.cachePolicy = .reloadIgnoringLocalCacheData
                if let kept { request.setValue(kept.etag, forHTTPHeaderField: "If-None-Match") }
            }
            let token = sessionToken
            let (data, response, trace) = try await load(request, callerContext: callerContext)
            if let kept, let http = response as? HTTPURLResponse, http.statusCode == 304 {
                try validate(response, keepStatus: true)
                diagnostics.answered(route: trace.route)
                return (kept.body, 200)
            }
            do { try validate(response, data: data) }
            catch { throw traced(error, with: trace, body: data) }
            guard let http = response as? HTTPURLResponse else { throw BellAPIError.invalidResponse }
            if conditional, let url = request.url {
                let etag = http.value(forHTTPHeaderField: "ETag")
                keep(etag.map { (token, $0, data) }, for: url)
            }
            if !(data.isEmpty || http.statusCode == 204),
               http.value(forHTTPHeaderField: "Content-Type")?.contains("application/json") != true {
                throw BellAPIError.invalidResponse
            }
            diagnostics.answered(route: trace.route)
            return (data, http.statusCode)
        } catch {
            try Task.checkCancellation()
            throw error
        }
    }

    private func keep(_ read: (token: String?, etag: String, body: Data)?, for url: URL) {
        conditionalLock.withLock {
            conditionalReads[url] = read
            guard url.path.hasSuffix("/messages") else { return }
            conditionalPages.removeAll { $0 == url }
            if read != nil { conditionalPages.append(url) }
            if conditionalPages.count > 4 { conditionalReads[conditionalPages.removeFirst()] = nil }
        }
    }

    /// Failures that mean the pooled connection is dead, so one retry on a new connection can succeed.
    /// - timedOut before the request's own timer: the shared connection died (its requests fail at the same instant).
    /// - timedOut on a reused connection: the app kept waiting on a connection nobody answers.
    /// - cannotConnectToHost on a reused connection: the pooled connection died. On a new one the server is really unreachable.
    /// - secureConnectionFailed on a reused connection: it already passed the handshake and dropped mid-body (b043a77c). On a new one it is a real TLS failure.
    static func isDeadConnection(_ code: URLError.Code, reused: Bool, beforeTimeout: Bool) -> Bool {
        code == .networkConnectionLost
            || code == .timedOut && (beforeTimeout || reused)
            || (code == .secureConnectionFailed || code == .cannotConnectToHost) && reused
    }

    private func load(_ request: URLRequest, callerContext: String? = nil) async throws -> (Data, URLResponse, BellRequestTrace) {
        let startedAt = Date()
        let startedState = diagnostics.requestStartAppState()
        let route = BellRequestTrace.route(for: request.url!.path)
        let method = request.httpMethod ?? "GET"
        var attempts = 1
        var metrics = BellTaskMetricsCollector()
        var attemptDetails: [BellRequestAttempt] = []
        var networkAttempts: [BellNetworkAttempt] = []
        let requestTimeoutMs = Int(request.timeoutInterval * 1_000)
        let sessionTimeoutMs = Int(session.configuration.timeoutIntervalForRequest * 1_000)
        func recordedAttempt(startedAt: Date, startedTick: UInt64, startedContinuousTick: UInt64,
                             startedState: BellAppStateSnapshot, returnedResponse: Bool,
                             path: BellPathSnapshot, error: Error?, metrics: URLSessionTaskMetrics?) -> BellRequestAttempt {
            networkAttempts.append(BellNetworkAttempt(metrics: metrics, error: error, pathAtStart: path,
                pathAtEnd: diagnostics.pathSnapshot(), endedTick: clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)))
            return BellRequestAttempt(startedAt: startedAt, startedContinuousTick: startedContinuousTick,
                finishedAt: Date(),
                elapsedMonotonicMs: Int((DispatchTime.now().uptimeNanoseconds - startedTick) / 1_000_000),
                elapsedContinuousMs: Int((clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) - startedContinuousTick) / 1_000_000),
                appStateAtStart: startedState, appStateAtEnd: diagnostics.requestAppStateSnapshot(),
                returnedResponse: returnedResponse, errorCode: (error as? URLError)?.errorCode, metrics: metrics)
        }
        // A write is never resent, so it must not ride a pooled connection that may be dead: a session of its own has an empty pool (eb39292e).
        let writeSession = method != "GET"
            ? URLSession(configuration: session.configuration, delegate: session.delegate, delegateQueue: nil) : nil
        defer { writeSession?.finishTasksAndInvalidate() }
        do {
            let (data, response): (Data, URLResponse)
            let firstStartedAt = Date()
            let firstStartedTick = DispatchTime.now().uptimeNanoseconds
            // 連続時計の開始tickを採ってから診断状態を読む。両方は原子的な同時観測ではない。
            let firstStartedContinuousTick = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
            let firstState = diagnostics.requestAppStateSnapshot()
            let firstPath = diagnostics.pathSnapshot()
            do {
                (data, response) = try await (writeSession ?? session).data(for: request, delegate: metrics)
                attemptDetails.append(recordedAttempt(startedAt: firstStartedAt, startedTick: firstStartedTick,
                    startedContinuousTick: firstStartedContinuousTick, startedState: firstState,
                    returnedResponse: true, path: firstPath, error: nil, metrics: metrics.snapshot()))
            }
            catch let error as URLError where method == "GET" && Self.isDeadConnection(error.code,
                reused: metrics.snapshot()?.transactionMetrics.last?.isReusedConnection == true,
                beforeTimeout: Double(DispatchTime.now().uptimeNanoseconds - firstStartedTick) / 1e9
                    < min(request.timeoutInterval, session.configuration.timeoutIntervalForRequest)) {
                attemptDetails.append(recordedAttempt(startedAt: firstStartedAt, startedTick: firstStartedTick,
                    startedContinuousTick: firstStartedContinuousTick, startedState: firstState,
                    returnedResponse: false, path: firstPath, error: error, metrics: metrics.snapshot()))
                try Task.checkCancellation()
                #if DEBUG
                Logger(subsystem: "app.bellteam.bellbot", category: "network").debug("GETの接続切断から1回だけ取り直す")
                #endif
                attempts = 2
                metrics = BellTaskMetricsCollector()
                let retryStartedAt = Date()
                let retryStartedTick = DispatchTime.now().uptimeNanoseconds
                let retryStartedContinuousTick = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
                let retryState = diagnostics.requestAppStateSnapshot()
                let retryPath = diagnostics.pathSnapshot()
                // A swapped-out server leaves several dead idle connections in the shared pool (52b5ec54: the retry was a reused connection too); a session of its own has an empty pool.
                let retrySession = URLSession(configuration: session.configuration, delegate: session.delegate, delegateQueue: nil)
                defer { retrySession.finishTasksAndInvalidate() }
                do {
                    (data, response) = try await retrySession.data(for: request, delegate: metrics)
                    attemptDetails.append(recordedAttempt(startedAt: retryStartedAt, startedTick: retryStartedTick,
                        startedContinuousTick: retryStartedContinuousTick, startedState: retryState,
                        returnedResponse: true, path: retryPath, error: nil, metrics: metrics.snapshot()))
                } catch {
                    attemptDetails.append(recordedAttempt(startedAt: retryStartedAt, startedTick: retryStartedTick,
                        startedContinuousTick: retryStartedContinuousTick, startedState: retryState,
                        returnedResponse: false, path: retryPath, error: error, metrics: metrics.snapshot()))
                    throw error
                }
            } catch {
                attemptDetails.append(recordedAttempt(startedAt: firstStartedAt, startedTick: firstStartedTick,
                    startedContinuousTick: firstStartedContinuousTick, startedState: firstState,
                    returnedResponse: false, path: firstPath, error: error, metrics: metrics.snapshot()))
                throw error
            }
            return (data, response, BellRequestTrace(route: route, method: method,
                startedAt: startedAt, failedAt: Date(), appStateAtStart: startedState,
                attempts: attempts, metrics: metrics.snapshot(), attemptDetails: attemptDetails,
                networkAttempts: networkAttempts, requestTimeoutMs: requestTimeoutMs, sessionTimeoutMs: sessionTimeoutMs,
                callerContext: callerContext,
                serverDiagnostic: BellRequestTrace.serverDiagnostic(from: response)))
        } catch {
            try Task.checkCancellation()
            let trace = BellRequestTrace(route: route, method: method, startedAt: startedAt,
                failedAt: Date(), appStateAtStart: startedState, attempts: attempts,
                metrics: metrics.snapshot(), attemptDetails: attemptDetails,
                networkAttempts: networkAttempts, requestTimeoutMs: requestTimeoutMs, sessionTimeoutMs: sessionTimeoutMs,
                callerContext: callerContext)
            throw traced(error, with: trace)
        }
    }

    private func traced(_ error: Error, with trace: BellRequestTrace, body: Data? = nil) -> Error {
        if let url = error as? URLError {
            var userInfo = url.userInfo
            userInfo[BellRequestTrace.userInfoKey] = trace
            return URLError(url.code, userInfo: userInfo)
        }
        if case BellAPIError.httpStatus(let status, let message, _) = error {
            var trace = trace
            trace.serverErrorCode = body.flatMap(BellRequestTrace.serverErrorCode(from:))
            return BellAPIError.httpStatus(status, message, trace)
        }
        return error
    }

    private func decode<T: Decodable>(_ type: T.Type, from data: Data, path: String, method: String,
                                      status: Int? = nil) throws -> T {
        do { return try decoder.decode(type, from: data) }
        catch let error as DecodingError {
            throw error.located(route: BellRequestTrace.decodingRoute(for: path), status: status)
        }
    }

    private func request(path: String, method: String) throws -> URLRequest {
        guard let baseURL else { throw BellAPIError.notConfigured }
        guard let url = URL(string: path, relativeTo: baseURL)?.absoluteURL else { throw BellAPIError.invalidResponse }
        var request = URLRequest(url: url)
        request.httpMethod = method
        if method == "POST", path.hasSuffix("/messages") { BellCrashContext.shared?.note(.message_send) }
        else if method != "GET", ["/api/settings", "/api/owner", "/api/user-rules", "/api/retention", "/api/ai-control"].contains(where: path.hasPrefix) { BellCrashContext.shared?.note(.settings_save) }
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let language = AppLanguage.selected() { request.setValue(language, forHTTPHeaderField: "Accept-Language") }
        if let sessionToken { request.setValue("Bearer \(sessionToken)", forHTTPHeaderField: "Authorization") }
        if let cookies = cookieStorage.cookies(for: url), !cookies.isEmpty {
            request.setValue(HTTPCookie.requestHeaderFields(with: cookies)["Cookie"], forHTTPHeaderField: "Cookie")
        }
        return request
    }

    /// ログインの呼び出し：403（コードが違う等）も本文で分かれるため、状態・本文・Retry-Afterをそのまま返す。
    func loginResponse(path: String, method: String, body: Data? = nil, timeout: TimeInterval? = nil) async throws -> (Data, Int, TimeInterval?) {
        var request = try request(path: path, method: method)
        if let timeout { request.timeoutInterval = timeout }
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response, trace) = try await load(request)
        do { try validate(response, data: data, keepStatus: true) }
        catch { throw traced(error, with: trace, body: data) }
        guard let http = response as? HTTPURLResponse else { throw BellAPIError.invalidResponse }
        return (data, http.statusCode, http.value(forHTTPHeaderField: "Retry-After").flatMap(TimeInterval.init))
    }

    private func validate(_ response: URLResponse, data: Data = Data(), keepStatus: Bool = false) throws {
        guard let http = response as? HTTPURLResponse else { throw BellAPIError.invalidResponse }
        if let responseURL = http.url,
           responseURL.host?.hasSuffix(".cloudflareaccess.com") == true || responseURL.path.hasPrefix("/cdn-cgi/access/") {
            throw BellAPIError.accessLoginRequired
        }
        guard let baseURL, let responseURL = http.url,
              responseURL.scheme == baseURL.scheme,
              responseURL.host == baseURL.host,
              responseURL.port == baseURL.port else { throw BellAPIError.unauthorized }
        if keepStatus { return }
        // 本体のセッションが有効なまま拒まれた403（FORBIDDEN）はトークンを消さない。確定した401と403 UNAUTHORIZEDだけが認証切れ（Accessの旧経路は403も認証切れ）。
        if http.statusCode == 401 || (http.statusCode == 403 && sessionToken == nil) { throw BellAPIError.unauthorized }
        if http.statusCode == 403 {
            struct ErrorCodeOnly: Decodable { let error: String }
            if (try? decoder.decode(ErrorCodeOnly.self, from: data))?.error == "UNAUTHORIZED" { throw BellAPIError.unauthorized }
        }
        guard (200..<300).contains(http.statusCode) else {
            struct ErrorBody: Decodable { let error: String; let message: String?; let reason: String? }
            let body = try? decoder.decode(ErrorBody.self, from: data)
            throw BellAPIError.httpStatus(http.statusCode, body?.message ?? body?.reason ?? body?.error)
        }
    }
}

final class SecretRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        // 認証切れ等のリダイレクト先へPOST本文を転送しない。
        completionHandler(nil)
    }
}

private final class BellTaskMetricsCollector: NSObject, URLSessionTaskDelegate {
    private let lock = NSLock()
    private var collected: URLSessionTaskMetrics?

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        lock.lock(); collected = metrics; lock.unlock()
    }

    func snapshot() -> URLSessionTaskMetrics? {
        lock.lock(); defer { lock.unlock() }
        return collected
    }
}

/// SSEの1行ずつの読み取り。`:`で始まるコメント行（keepalive）は読み飛ばし、空行でイベントを確定する。
struct SSEParser {
    private var line = Data()
    private var eventData = Data()
    private var eventName: String?
    private(set) var lastEventName: String?

    mutating func feed(_ byte: UInt8) throws -> [String: Any]? {
        if byte == 13 { return nil }
        if byte != 10 { line.append(byte); return nil }
        defer { line.removeAll(keepingCapacity: true) }
        if line.isEmpty {
            defer {
                eventData.removeAll(keepingCapacity: true)
                eventName = nil
            }
            guard !eventData.isEmpty else { return nil }
            guard let payload = try JSONSerialization.jsonObject(with: eventData) as? [String: Any] else { throw BellAPIError.invalidResponse }
            lastEventName = eventName
            return payload
        }
        if line.starts(with: "event:".utf8) {
            eventName = String(decoding: line.dropFirst(6), as: UTF8.self)
                .trimmingCharacters(in: .whitespaces)
        }
        if line.starts(with: "data:".utf8) {
            if !eventData.isEmpty { eventData.append(10) }
            eventData.append(contentsOf: line.dropFirst(5))
        }
        #if DEBUG
        if line.elementsEqual(": keepalive".utf8) {
            Logger(subsystem: "app.bellteam.bellbot", category: "network").debug("SSEのkeepaliveを受信")
        }
        #endif
        return nil
    }
}
