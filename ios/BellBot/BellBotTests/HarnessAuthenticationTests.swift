import XCTest
@testable import BellBot

@MainActor
final class HarnessAuthenticationTests: XCTestCase {
    private let codex = HarnessAuthenticationOption(id: "codex", name: "Codex", members: 19, startWarning: "今の認証が消えます。")

    func testStartConfirmationMatchesTheWebForEveryOfficialState() {
        XCTAssertTrue(codex.needsStartConfirmation(nil))
        for status in [OfficialAuthenticationStatus.waiting, .authenticated, .failed] {
            XCTAssertTrue(codex.needsStartConfirmation(auth(status)))
        }
        XCTAssertFalse(codex.needsStartConfirmation(auth(.blocked)))
        let claude = HarnessAuthenticationOption(id: "claude", name: "Claude", members: 10, startWarning: nil)
        XCTAssertFalse(claude.needsStartConfirmation(auth(.authenticated)))
    }

    /// `?slot=` and `?terminalId=` never go together; a terminal wins and its id is percent-encoded.
    func testQueryIsSlotOrTerminal() {
        XCTAssertEqual(HarnessAuthenticationFlow.query(slot: nil, terminalId: nil), "")
        XCTAssertEqual(HarnessAuthenticationFlow.query(slot: "2nd", terminalId: nil), "?slot=2nd")
        XCTAssertEqual(HarnessAuthenticationFlow.query(slot: "2nd", terminalId: "rabbit linux"), "?terminalId=rabbit%20linux")
        let flow = HarnessAuthenticationFlow(harness: codex, api: BellAPI(baseURL: URL(string: "https://terminal-auth.test.invalid")!), terminalId: "mac")
        XCTAssertEqual(flow.terminalId, "mac")
    }

    func testUnsupportedReloginCapabilityAndOldServerDecode() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let current = try decoder.decode(HarnessAuthenticationOption.self, from: Data(#"{"id":"fixture","name":"Fixture","members":1,"start_warning":"公式CLIで認証してください。","relogin_supported":false}"#.utf8))
        XCTAssertEqual(current.reloginSupported, false)
        XCTAssertFalse(current.needsStartConfirmation(auth(.authenticated)))
        let old = try decoder.decode(HarnessAuthenticationOption.self, from: Data(#"{"id":"codex","name":"Codex","members":1,"start_warning":"今の認証が消えます。"}"#.utf8))
        XCTAssertNil(old.reloginSupported)
        XCTAssertTrue(old.needsStartConfirmation(auth(.authenticated)), "旧サーバーの表示を維持する")
    }

    /// a365: a retired harness string and its read-only notices decode; a server without them still decodes.
    func testRetiredHarnessNoticesDecode() throws {
        let decoder = JSONDecoder()
        let bot = try decoder.decode(Bot.self, from: Data(#"{"id":"b","name":"n","displayName":"n","harness":"antigravity","model":"","reasoningEffort":"","fastMode":false,"color":"violet","profileText":"","personality":"","speechStyle":"","position":"","role":"","avatar":"","online":false,"harnessNotice":"別のAIを選んでください。"}"#.utf8))
        XCTAssertEqual(bot.harness, "antigravity")
        XCTAssertEqual(bot.harnessNotice, "別のAIを選んでください。")
        let plain = try decoder.decode(Bot.self, from: Data(#"{"id":"b","name":"n","displayName":"n","harness":"codex","model":"","reasoningEffort":"","fastMode":false,"color":"violet","profileText":"","personality":"","speechStyle":"","position":"","role":"","avatar":"","online":false}"#.utf8))
        XCTAssertNil(plain.harnessNotice)
        let setup = try decoder.decode(SetupResponse.self, from: Data(#"{"phase":"ready","harness":"antigravity","harnesses":[],"guideBotId":"g","complete":false,"auth":null,"harnessNotice":"X"}"#.utf8))
        XCTAssertEqual(setup.harnessNotice, "X")
        let settings = try decoder.decode(FeatureSettingsResponse.self, from: Data(#"{"settings":[],"backgroundAgent":null,"backgroundAgentNotice":"Y"}"#.utf8))
        XCTAssertEqual(settings.backgroundAgentNotice, "Y")
    }

    func testUnsupportedReloginStillAllowsFirstAuthentication() {
        let fixture = HarnessAuthenticationOption(id: "fixture", name: "Fixture", members: 1,
                                                      startWarning: "公式CLIで認証してください。", reloginSupported: false)
        XCTAssertFalse(fixture.canStart(nil), "状態を読めない間は始めない")
        XCTAssertFalse(fixture.canStart(auth(.authenticated)))
        XCTAssertTrue(fixture.canStart(auth(.blocked)))
        XCTAssertTrue(fixture.canStart(auth(.failed)))
        let codex = HarnessAuthenticationOption(id: "codex", name: "Codex", members: 1, startWarning: nil)
        XCTAssertTrue(codex.canStart(nil))
        XCTAssertTrue(codex.canStart(auth(.authenticated)))
    }

    func testViewingTheStateDoesNotStartOrCancelAuthentication() async throws {
        let log = RequestLog()
        let flow = makeFlow(log) { _, _ in (200, self.response("authenticated")) }
        try await flow.refresh()
        XCTAssertEqual(flow.auth?.status, .authenticated)
        XCTAssertFalse(flow.started)
        XCTAssertFalse(flow.busy)
        XCTAssertEqual(log.paths, ["GET /api/harness-auth/codex"])
    }

    func testStartResponseAndCompletionUseTheTypedEndpoints() async throws {
        let log = RequestLog()
        let flow = makeFlow(log) { request, _ in
            let state = request.url!.path.hasSuffix("/input") ? "authenticated" : "waiting"
            return (200, self.response(state, input: true))
        }
        try await flow.start()
        XCTAssertTrue(flow.started)
        XCTAssertEqual(flow.auth?.userCode, "TEST-CODE")
        XCTAssertEqual(flow.auth?.inputRequired, true)
        try await flow.respond(.authorizationCode("TEST-CODE-RESPONSE"), for: XCTUnwrap(flow.auth?.authUi))
        XCTAssertEqual(flow.auth?.status, .authenticated)
        XCTAssertFalse(flow.started)
        XCTAssertEqual(log.paths, ["POST /api/harness-auth/codex/start", "POST /api/harness-auth/codex/input"])
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(XCTUnwrap(log.bodies.last).utf8)) as? [String: Any])
        XCTAssertEqual(body["prompt_digest"] as? String, String(repeating: "a", count: 64))
        XCTAssertEqual((body["binding"] as? [String: Any])?["native_id"] as? String, "native")
        XCTAssertEqual((body["response"] as? [String: String])?["kind"], "authorization_code")
        XCTAssertEqual((body["response"] as? [String: String])?["value"], "TEST-CODE-RESPONSE")
        XCTAssertNil(body["text"])
        XCTAssertNil(body["key"])
    }

    func testCancelRechecksTheRealStateInsteadOfAssumingTheOldLoginSurvives() async throws {
        let log = RequestLog()
        let flow = makeFlow(log) { request, _ in
            if request.url!.path.hasSuffix("/cancel") { return (200, #"{"harness":"codex","auth":null}"#) }
            return (200, self.response(request.httpMethod == "POST" ? "waiting" : "blocked"))
        }
        try await flow.start()
        try await flow.cancel()
        XCTAssertFalse(flow.started)
        XCTAssertEqual(flow.auth?.status, .blocked)
        XCTAssertEqual(log.paths.suffix(2), ["POST /api/harness-auth/codex/cancel", "GET /api/harness-auth/codex"])
        XCTAssertFalse(log.paths.contains("POST /api/harness-auth/codex/input"))
    }

    func testRemoveSignsOutThroughTheOwnersRouteOfEachAI() async throws {
        let log = RequestLog()
        let flow = makeFlow(log) { request, _ in (200, self.response(request.httpMethod == "POST" ? "blocked" : "authenticated")) }
        try await flow.remove()
        XCTAssertEqual(flow.auth?.status, .blocked)
        XCTAssertEqual(log.paths, ["POST /api/harness-auth/codex/remove"])

        let claudeLog = RequestLog()
        let claude = HarnessAuthenticationOption(id: "claude", name: "Claude", members: 1, startWarning: nil)
        let second = HarnessAuthenticationFlow(harness: claude, api: makeAPI(claudeLog) { request, _ in
            request.httpMethod == "DELETE" ? (200, #"{"harness":"claude","slot":"2nd","loggedIn":false}"#) : (200, self.response("blocked"))
        }, slot: "2nd")
        try await second.remove()
        XCTAssertEqual(second.auth?.status, .blocked)
        XCTAssertEqual(claudeLog.paths, ["DELETE /api/accounts/claude/2nd/login", "GET /api/harness-auth/claude?slot=2nd"])
    }

    func testFailedStartIsNotRetriedOrReportedAsStarted() async throws {
        let log = RequestLog()
        let flow = makeFlow(log) { _, _ in (409, #"{"error":"HARNESS_AUTH_RELOGIN_UNSUPPORTED","message":"BellTeamを更新してください。"}"#) }
        do {
            try await flow.start()
            XCTFail("公式認証の失敗を成功扱いしない")
        } catch BellAPIError.httpStatus(let status, let message, _) {
            XCTAssertEqual(status, 409)
            XCTAssertEqual(message, "BellTeamを更新してください。")
        }
        XCTAssertFalse(flow.started)
        XCTAssertFalse(flow.busy)
        XCTAssertEqual(log.paths.count, 1)
    }

    func testUnknownAuthenticationStatusIsAnInvalidResponse() async throws {
        let log = RequestLog()
        let flow = makeFlow(log) { _, _ in (200, self.response("unknown")) }
        do {
            try await flow.refresh()
            XCTFail("未知の認証状態で進めない")
        } catch is DecodingError { }
        XCTAssertNil(flow.auth)
        XCTAssertFalse(flow.busy)
        XCTAssertEqual(log.paths.count, 1)
    }

    func testWaitingPollDoesNotDisableTheInputControls() async throws {
        let log = RequestLog()
        let flow = makeFlow(log) { _, _ in (200, self.response("waiting", input: true)) }
        try await flow.start()
        var steps = 0
        let observation = flow.machine.objectWillChange.sink { steps += 1 }
        try await flow.poll()
        observation.cancel()
        XCTAssertEqual(steps, 0, "自動照会で入力を無効にしない")
        XCTAssertFalse(flow.busy)
        XCTAssertTrue(flow.started)
    }

    func testUnknownResponseRequiresExplicitRefreshBeforeAnotherInput() async throws {
        let log = RequestLog()
        let flow = makeFlow(log) { request, _ in
            if request.url!.path.hasSuffix("/input") {
                return (502, #"{"error":"AUTH_RESPONSE_UNCONFIRMED","message":"認証結果を確認できませんでした。状態を更新してください。"}"#)
            }
            return (200, self.response("waiting", input: true))
        }
        try await flow.start()
        let ui = try XCTUnwrap(flow.auth?.authUi)
        do {
            try await flow.respond(.authorizationCode("TEST"), for: ui)
            XCTFail("結果不明を成功扱いしない")
        } catch BellAPIError.httpStatus(let status, _, _) { XCTAssertEqual(status, 502) }
        XCTAssertTrue(flow.needsRefresh)
        let count = log.paths.count
        try await flow.poll()
        XCTAssertEqual(log.paths.count, count, "結果不明後に自動GETしない")
        do {
            try await flow.respond(.authorizationCode("TEST"), for: ui)
            XCTFail("明示GETまで二重入力を認めない")
        } catch BellAPIError.server { }
        XCTAssertEqual(log.paths.count, count, "POSTを再送しない")
        try await flow.refresh()
        XCTAssertFalse(flow.needsRefresh)
        XCTAssertEqual(log.paths.last, "GET /api/harness-auth/codex")
    }

    /// 11-11 20:0x JST：サーバーはpaste_codeで待っていたのに、行は/api/accountsのloggedInで「認証済み」を出した。段階はサーバーの公式認証だけで決める。
    func testProgressNeverLooksFinishedWhileTheServerWaits() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let waiting = try decoder.decode(HarnessAuthenticationResponse.self, from: Data(response("waiting", input: true).utf8)).auth
        XCTAssertEqual(AuthenticationProgress(waiting), .waitingCode)
        XCTAssertEqual(AuthenticationProgress(waiting).badge, "コード待ち")
        XCTAssertTrue(AuthenticationProgress(waiting).detail.hasPrefix("まだ終わっていません。"))
        XCTAssertEqual(AuthenticationProgress(waiting, sending: true), .sendingCode)
        XCTAssertEqual(AuthenticationProgress(auth(.waiting)), .confirming)
        XCTAssertEqual(AuthenticationProgress(auth(.authenticated)), .done)
        XCTAssertEqual(AuthenticationProgress(auth(.authenticated), signedOut: true), .needsLogin, "失効したslotを認証済みと見せない")
        XCTAssertEqual(AuthenticationProgress(auth(.blocked)), .needsLogin)
        // 11-14 12:01 JST：未ログインの2つ目のslotはstart後もblocked+paste_code。カードが「ログインが必要」で止まった。
        let openBlocked = try decoder.decode(HarnessAuthenticationResponse.self, from: Data(response("blocked", input: true).utf8)).auth
        XCTAssertEqual(AuthenticationProgress(openBlocked), .waitingCode)
        var startedBlocked = auth(.blocked); startedBlocked.sessionId = "session"
        XCTAssertEqual(AuthenticationProgress(startedBlocked), .confirming)
        XCTAssertEqual(AuthenticationProgress(nil, loaded: false), .checking)
        XCTAssertEqual(AuthenticationProgress(nil), .unknown)
        let failed = SetupAuthentication(status: .failed, url: nil, userCode: nil, inputRequired: false, message: "通信できません。", authUi: nil)
        XCTAssertEqual(AuthenticationProgress(failed).detail, "認証できませんでした。理由：通信できません。")
        let failedStage = SetupAuthentication(status: .waiting, url: nil, userCode: nil, inputRequired: false, message: nil,
            authUi: try decoder.decode(AuthenticationUI.self, from: Data(#"{"schema":"aiterm.auth-ui.v1","stage":"failed","title":"失敗","message":"コードが違います。","binding":null,"url":null,"user_code":null,"input":null,"prompt_digest":null,"choices":[]}"#.utf8)))
        XCTAssertEqual(AuthenticationProgress(failedStage), .failed("コードが違います。"))
        XCTAssertFalse(AuthenticationProgress(failedStage).inProgress, "失敗を出した後は読み直さない（画面のpollingもこの判定）")
        XCTAssertTrue(AuthenticationProgress(waiting).inProgress)
        XCTAssertNil(AuthenticationProgress.done.action, "使える行に主ボタンを出さない")
        XCTAssertEqual(AuthenticationProgress.needsLogin.action, "認証する")
        XCTAssertEqual(AuthenticationProgress.waitingCode.action, "続ける")
        for progress in [AuthenticationProgress.checking, .unknown, .waitingSite, .waitingCode, .sendingCode, .confirming, .failed(nil), .needsLogin] {
            XCTAssertNotEqual(progress.badge, "認証済み")
            XCTAssertNotEqual(progress.tint, .green)
        }
    }

    /// 開き直した画面でも、サーバーに端末が開いていれば「やめる」を出せる。
    func testSessionOpenFollowsTheServerSession() async throws {
        let log = RequestLog()
        let flow = makeFlow(log) { _, _ in
            (200, #"{"harness":"codex","auth":{"status":"waiting","url":null,"user_code":null,"input_required":false,"message":null,"session_id":"s1"}}"#)
        }
        try await flow.refresh()
        XCTAssertFalse(flow.started)
        XCTAssertTrue(flow.sessionOpen)
    }

    // MARK: a451 install state

    private func install(_ state: String, busy: Bool = false, action: String? = "install", lastError: String = "null", source: String = "null") -> String {
        #"{"state":"\#(state)","version":null,"source":\#(source),"busy":\#(busy),"lastError":\#(lastError),"message":"文\#(state)","action":\#(action.map { "\"" + $0 + "\"" } ?? "null"),"label":\#(action == nil ? "null" : "\"最新版を入れる\"")}"#
    }

    /// opencode-seat.md "Failures": a known code reads in the app's language on the shown row; any other keeps the server's text.
    func testOpenCodeFailureRowUsesAppTextOnlyForKnownCodes() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let shown = { (code: String) throws -> String? in
            try decoder.decode(TimelineMessage.self, from: Data(#"{"id":"m","at":"2027-01-01T00:00:00Z","kind":"error","message":"server text","code":"\#(code)"}"#.utf8))
                .namingClones { _ in nil }.message
        }
        for code in ["PLAN_NOT_ELIGIBLE", "TRIAL_ENDED", "ALLOWANCE_USED", "SIGN_IN_EXPIRED", "NOT_SIGNED_IN", "API_LIMIT_USED", "CREDIT_USED", "API_KEY_PROBLEM", "KEY_PROBLEM", "RATE_LIMITED", "API_KEY_OFF", "CREDIT_OFF"] {
            XCTAssertNotEqual(try shown("OPENCODE_" + code), "server text", code)
        }
        XCTAssertEqual(try shown("OPENCODE_SOMETHING_NEW"), "server text")
        for code in ["SIGN_IN_EXPIRED", "NOT_SIGNED_IN"] {
            XCTAssertTrue(try XCTUnwrap(shown("OPENCODE_" + code)).contains(SettingsPage.ai.title), "\(code) names the page the user sees")
        }
    }

    /// opencode-seat.md "Google's data terms come first": the row and the snapshot carry `startTerms`.
    func testStartTermsAreReadFromTheRowAndTheSnapshot() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let row = try decoder.decode(HarnessAuthenticationOption.self, from: Data(#"{"id":"opencode","name":"OpenCode","members":0,"start_warning":null,"startTerms":"terms"}"#.utf8))
        XCTAssertEqual(row.startTerms, "terms")
        XCTAssertEqual(try decoder.decode(HarnessAuthenticationResponse.self, from: Data(#"{"harness":"opencode","auth":null,"startTerms":"terms"}"#.utf8)).startTerms, "terms")
    }

    /// gw06b/c/e: the gemini-web row carries login inline; no per-id read, no CLI. Unknown states are unknown, never guessed.
    func testGeminiWebRowStateComesFromItsInlineLogin() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let option = { (login: String) in try decoder.decode(HarnessAuthenticationOption.self, from: Data(#"{"id":"gemini-web","name":"Gemini Web","members":2,"start_warning":null,"relogin_supported":false\#(login)}"#.utf8)) }
        let ready = try XCTUnwrap(option(#","login":{"state":"ready","notice":null}"#).login)
        XCTAssertEqual(AuthenticationProgress(login: ready), .done)
        let required = try XCTUnwrap(option(#","login":{"state":"login_required","notice":"Gemini Webにログインしてください"}"#).login)
        XCTAssertEqual(AuthenticationProgress(login: required), .needsLogin)
        XCTAssertEqual(required.notice, "Gemini Webにログインしてください")
        let future = try XCTUnwrap(option(#","login":{"state":"from-the-future","notice":null}"#).login)
        XCTAssertEqual(AuthenticationProgress(login: future), .unknown)
        XCTAssertEqual(future.$state, "from-the-future")
        XCTAssertNil(try option("").login, "an older server has no login")
        XCTAssertNil(try option(#","login":"garbled""#).login, "a body this app cannot read must not fail the list")
    }

    func testInstallObjectDecodesAndOldServerAndUnreadableReadAsAbsent() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let option = { (extra: String) in try decoder.decode(HarnessAuthenticationOption.self, from: Data(#"{"id":"codex","name":"Codex","members":1,"start_warning":null\#(extra)}"#.utf8)) }
        let current = try XCTUnwrap(option(#","install":\#(install("not_installed"))"#).install)
        XCTAssertEqual(current.state, .notInstalled)
        XCTAssertTrue(current.isMissing)
        XCTAssertTrue(current.canPress)
        XCTAssertEqual(current.message, "文not_installed", "the server's sentence, as given")
        XCTAssertNil(try option("").install, "an older server has no install object")
        XCTAssertNil(try option(#","install":{"state":"from-the-future"}"#).install, "a body this app cannot read must not fail the list")
        let updating = try XCTUnwrap(option(#","install":\#(install("installed", busy: true, action: nil, lastError: #"{"code":"CLI_INSTALL_NETWORK","message":"x"}"#, source: #""image""#))"#).install)
        XCTAssertFalse(updating.isMissing, "an update of a CLI that works keeps the login")
        XCTAssertFalse(updating.canPress)
        XCTAssertTrue(updating.needsPolling)
        XCTAssertEqual(updating.lastError?.code, "CLI_INSTALL_NETWORK")
    }

    func testMissingCLIOverridesTheLoginStageAndNothingElseDoes() throws {
        let decode = { (state: String) in try JSONDecoder().decode(CLIInstall.self, from: Data(self.install(state).utf8)) }
        for (state, badge) in [("not_installed", "未インストール"), ("installing", "入れています"), ("failed", "入れられません")] {
            let progress = AuthenticationProgress(auth(.authenticated), install: try decode(state))
            XCTAssertEqual(progress.badge, badge)
            XCTAssertEqual(progress.detail, "文\(state)")
            XCTAssertNil(progress.action)
            XCTAssertFalse(progress.inProgress, "the install section polls itself; no login is read")
        }
        for state in ["installed", "checking"] {
            XCTAssertEqual(AuthenticationProgress(auth(.authenticated), install: try decode(state)), .done)
        }
    }

    func testPressUsesTheInstallRouteAndTakesTheServersAnswer() async throws {
        let log = RequestLog()
        let busy = install("not_installed", busy: true, action: nil)
        HarnessAuthProtocol.handler = { request in
            log.append(request, body: Self.body(request))
            return (200, #"{"harness":"codex","install":\#(busy)}"#)
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HarnessAuthProtocol.self]
        let session = URLSession(configuration: configuration)
        addTeardownBlock { session.invalidateAndCancel(); HarnessAuthProtocol.handler = nil }
        let api = BellAPI(baseURL: URL(string: "https://auth.test.invalid"), session: session, diagnostics: BellDiagnostics(onReport: { _, _, _, _ in }))
        let start = try JSONDecoder().decode(CLIInstall.self, from: Data(install("not_installed").utf8))
        let flow = HarnessInstallFlow(harness: "codex", api: api, install: start)
        try await flow.press()
        XCTAssertEqual(flow.install?.busy, true)
        XCTAssertEqual(flow.install?.canPress, false)
        try await flow.refresh()
        XCTAssertEqual(log.paths, ["POST /api/harness-auth/codex/install", "GET /api/harness-auth/codex/install"])
        let none = HarnessInstallFlow(harness: "codex", api: api, install: nil)
        try await none.refresh()
        XCTAssertEqual(log.paths.count, 2, "an older server (no install object) is never asked")
    }

    func testClaudeResetSendsOnlyTheSelectedSlotsConfirmedObservations() async throws {
        let log = RequestLog()
        let api = makeAPI(log) { request, _ in
            if request.httpMethod == "GET" {
                return (200, #"{"harnesses":[{"harness":"claude","slots":[{"slot":"1st","limits":[{"scope":"all","limitId":"other-slot"}],"seats":[]},{"slot":"2nd","limits":[{"scope":"sonnet","limitId":"observed"}],"seats":[]}]}]}"#)
            }
            return (200, #"{"slot":"2nd","clearedScopes":[],"limits":[{"scope":"sonnet","limitId":"newer"}]}"#)
        }
        let list: HarnessAccountsResponse = try await api.get(HarnessAccountsResponse.exactPath)
        let selected = try XCTUnwrap(list.harnesses.first?.slots.last)
        let request = try XCTUnwrap(AccountLimitResetRequest(slot: selected))
        let result = try await api.resetAccountLimits(request)
        XCTAssertEqual(result.slot, "2nd")
        XCTAssertTrue(result.clearedScopes.isEmpty)
        XCTAssertEqual(result.limits.map(\.limitId), ["newer"])
        XCTAssertEqual(log.paths, ["GET /api/accounts?limitScopes=exact", "POST /api/accounts/claude/2nd/limits/reset?limitScopes=exact"])
        let body = try JSONDecoder().decode([String: [[String: String]]].self, from: Data(XCTUnwrap(log.bodies.last).utf8))
        XCTAssertEqual(body, ["observedLimits": [["scope": "sonnet", "limitId": "observed"]]])
    }

    func testClaudeResetSurfacesOldServerAndInvalidRequestWithoutRetry() async throws {
        let slot = AccountSlot(slot: "1st", loggedIn: true, label: nil, history: nil,
                               limits: [AccountLimit(scope: "all", resetAt: nil, limitId: "observed")], seats: [])
        let request = try XCTUnwrap(AccountLimitResetRequest(slot: slot))
        for (status, code) in [(404, "NOT_FOUND"), (400, "ACCOUNT_LIMIT_RESET_INVALID")] {
            let log = RequestLog()
            let api = makeAPI(log) { _, _ in (status, #"{"error":"\#(code)"}"#) }
            do {
                _ = try await api.resetAccountLimits(request)
                XCTFail("Expected HTTP \(status)")
            } catch BellAPIError.httpStatus(let received, let message, _) {
                XCTAssertEqual(received, status)
                XCTAssertEqual(message, code)
            }
            XCTAssertEqual(log.paths, ["POST /api/accounts/claude/1st/limits/reset?limitScopes=exact"])
        }
    }

    private func terminalResponse(alive: Bool = true, extra: String = "") -> String {
        #"{"harness":"codex","auth":{"status":"waiting","url":null,"user_code":null,"input_required":false,"message":null,"session_id":"s1","terminal":{"screen":"Paste code:","alive":\#(alive),"seq":3}}\#(extra)}"#
    }

    /// auth-unification D3: the live screen wins over the scraped stage; without it the old stages stay.
    func testLiveTerminalStageInputAndOldServerFallback() async throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let live = try decoder.decode(HarnessAuthenticationResponse.self, from: Data(terminalResponse().utf8)).auth
        XCTAssertEqual(AuthenticationProgress(live), .inTerminal)
        XCTAssertTrue(AuthenticationProgress.inTerminal.inProgress)
        XCTAssertEqual(live?.terminal?.screen, "Paste code:")
        let guidedJSON = terminalResponse().replacingOccurrences(of: #""session_id""#, with: #""auth_ui":{"schema":"aiterm.auth-ui.v1","stage":"paste_code","title":"t","message":"m","input":"authorization_code","choices":[]},"session_id""#)
        let guided = try XCTUnwrap(decoder.decode(HarnessAuthenticationResponse.self, from: Data(guidedJSON.utf8)).auth)
        XCTAssertEqual(AuthenticationProgress(guided), .waitingCode, "guidance wins over the live screen")
        XCTAssertFalse(AuthenticationInstructions.expandsTerminal(guided))
        XCTAssertTrue(AuthenticationInstructions.expandsTerminal(try XCTUnwrap(live)))
        XCTAssertEqual(AuthenticationTerminalPanel.trimmed("\n  \nCode:\n\n> \n   \n"), "Code:\n\n> ")
        let exited = try decoder.decode(HarnessAuthenticationResponse.self, from: Data(terminalResponse(alive: false).utf8)).auth
        XCTAssertEqual(AuthenticationProgress(exited), .confirming, "the CLI left: no input, the final screen stays visible")
        XCTAssertNil(try decoder.decode(HarnessAuthenticationResponse.self, from: Data(response("waiting").utf8)).auth?.terminal, "old server: no terminal")

        let log = RequestLog()
        let flow = makeFlow(log) { _, _ in (200, self.terminalResponse()) }
        try await flow.refresh()
        try await flow.sendTerminal(text: "abc", submit: true)
        try await flow.sendTerminal(key: "Up")
        XCTAssertFalse(flow.busy, "keys must not disable the field")
        XCTAssertEqual(log.paths, ["GET /api/harness-auth/codex", "POST /api/harness-auth/codex/input", "POST /api/harness-auth/codex/input"])
        let first = try JSONSerialization.jsonObject(with: Data(log.bodies[1].utf8)) as? [String: AnyHashable]
        XCTAssertEqual(first, ["session_id": "s1", "text": "abc", "submit": true])
        let second = try JSONSerialization.jsonObject(with: Data(log.bodies[2].utf8)) as? [String: AnyHashable]
        XCTAssertEqual(second, ["session_id": "s1", "key": "Up"])
    }

    /// The snapshot's startWarning (null = none) and removable override the row; an older server keeps the legacy rules.
    func testSnapshotStartWarningAndRemovable() async throws {
        let log = RequestLog()
        let current = makeFlow(log) { _, _ in (200, self.terminalResponse(extra: #","start_warning":null,"removable":false"#)) }
        XCTAssertTrue(current.needsStartConfirmation, "before the first read the row's warning applies")
        try await current.refresh()
        XCTAssertNil(current.startWarning)
        XCTAssertFalse(current.needsStartConfirmation, "non-destructive: no warning")
        XCTAssertFalse(current.canRemove)
        let warned = makeFlow(log) { _, _ in (200, self.terminalResponse(extra: #","start_warning":"今の認証が消えます（keyring）。","removable":true"#)) }
        try await warned.refresh()
        XCTAssertEqual(warned.startWarning, "今の認証が消えます（keyring）。")
        XCTAssertTrue(warned.canRemove)
        let old = makeFlow(log) { _, _ in (200, self.response("authenticated")) }
        try await old.refresh()
        XCTAssertEqual(old.startWarning, "今の認証が消えます。")
        XCTAssertTrue(old.canRemove)
        let terminal = HarnessAuthenticationFlow(harness: codex, api: makeAPI(log) { _, _ in (200, self.response("authenticated")) }, terminalId: "mac")
        try await terminal.refresh()
        XCTAssertFalse(terminal.canRemove, "older server: no remote remove")

        let claudeLog = RequestLog()
        let claude = HarnessAuthenticationFlow(harness: HarnessAuthenticationOption(id: "claude", name: "Claude", members: 1, startWarning: nil),
            api: makeAPI(claudeLog) { _, _ in (200, self.terminalResponse(extra: #","removable":true"#)) })
        try await claude.refresh()
        try await claude.remove()
        XCTAssertEqual(claudeLog.paths, ["GET /api/harness-auth/claude", "POST /api/harness-auth/claude/remove"], "new server: one remove route for every AI")
    }

    private func auth(_ status: OfficialAuthenticationStatus) -> SetupAuthentication {
        SetupAuthentication(status: status, url: nil, userCode: nil, inputRequired: false, message: nil, authUi: nil)
    }

    private func response(_ status: String, input: Bool = false) -> String {
        let ui = #""auth_ui":{"schema":"aiterm.auth-ui.v1","stage":"paste_code","title":"認証コード","message":"表示されたコードを入力","binding":{"session_id":"session","launch_id":null,"metadata_identity":"metadata","native_id":"native","pane_id":"pane","server_pid":101,"server_started":"2026-10-25T00:00:00Z","pane_pid":102,"pane_started":"2026-10-25T00:00:01Z"},"url":"https://example.com/auth","user_code":null,"input":"authorization_code","prompt_digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","choices":[]}"#
        return #"{"harness":"codex","auth":{"status":"\#(status)","url":"https://example.com/auth","user_code":"TEST-CODE","input_required":\#(input),"message":null\#(input ? "," + ui : "")}}"#
    }

    private func makeFlow(_ log: RequestLog, handler: @escaping (URLRequest, String) -> (Int, String)) -> HarnessAuthenticationFlow {
        HarnessAuthenticationFlow(harness: codex, api: makeAPI(log, handler: handler))
    }

    private func makeAPI(_ log: RequestLog, handler: @escaping (URLRequest, String) -> (Int, String)) -> BellAPI {
        HarnessAuthProtocol.handler = { request in
            let body = Self.body(request)
            log.append(request, body: body)
            return handler(request, body)
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [HarnessAuthProtocol.self]
        let session = URLSession(configuration: configuration)
        addTeardownBlock { session.invalidateAndCancel(); HarnessAuthProtocol.handler = nil }
        return BellAPI(baseURL: URL(string: "https://auth.test.invalid"), session: session, diagnostics: BellDiagnostics(onReport: { _, _, _, _ in }))
    }

    nonisolated private static func body(_ request: URLRequest) -> String {
        if let data = request.httpBody { return String(decoding: data, as: UTF8.self) }
        guard let stream = request.httpBodyStream else { return "" }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            data.append(contentsOf: buffer.prefix(count))
        }
        return String(decoding: data, as: UTF8.self)
    }
}

private final class RequestLog {
    private let lock = NSLock()
    private var records: [(String, String)] = []
    var paths: [String] { lock.withLock { records.map(\.0) } }
    var bodies: [String] { lock.withLock { records.map(\.1) } }
    func append(_ request: URLRequest, body: String) {
        let url = request.url!
        let query = url.query.map { "?" + $0 } ?? ""
        lock.withLock { records.append(("\(request.httpMethod!) \(url.path)\(query)", body)) }
    }
}

private final class HarnessAuthProtocol: URLProtocol {
    static var handler: ((URLRequest) -> (Int, String))?
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "auth.test.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, body) = Self.handler!(request)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() { }
}
