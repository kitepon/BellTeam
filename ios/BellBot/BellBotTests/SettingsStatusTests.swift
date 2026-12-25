import Foundation
import SwiftUI
import XCTest
@testable import BellBot

/// The settings home's live lines and badges (pure functions of what was loaded), the notification page's four states,
/// and the RULES text reader behind チームの決まり.
@MainActor
final class SettingsStatusTests: XCTestCase {
    private func entry(_ id: String, _ name: String, _ progress: AuthenticationProgress, slot: String? = nil) -> AIAuthEntry {
        AIAuthEntry(harnessID: id, name: name, slot: slot, progress: progress)
    }

    // MARK: AIの認証

    /// Epinel #1114: only 404 is an older server; a 5xx, a network failure or an undecodable body is unreadable,
    /// and the home then says 確認できません instead of 「すべて認証済み」.
    func testAccountsReadFailureIsUnreadableExceptFor404() {
        XCTAssertEqual(ClaudeAccountsRead.failure(BellAPIError.httpStatus(404, nil)), .oldServer)
        XCTAssertEqual(ClaudeAccountsRead.failure(BellAPIError.httpStatus(500, "障害")), .unreadable)
        XCTAssertEqual(ClaudeAccountsRead.failure(BellAPIError.httpStatus(503, nil)), .unreadable)
        XCTAssertEqual(ClaudeAccountsRead.failure(URLError(.timedOut)), .unreadable)
        let decoding = DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "bad body"))
        XCTAssertEqual(ClaudeAccountsRead.failure(decoding), .unreadable)
        let unreadable = SettingsSummary.ai([entry("claude", "Claude", .done), entry("codex", "Codex", .done), ClaudeAccountsRead.unreadableEntry])
        XCTAssertEqual(unreadable.badge, "確認できません")
        XCTAssertNotEqual(unreadable.line, "すべて認証済み")
        XCTAssertTrue(unreadable.needsAttention)
        XCTAssertEqual(unreadable.attentionRoute, .page(.ai), "一覧を読めない時は認証の一覧へ（どの席かは分からない）")
        XCTAssertEqual(SettingsSummary.ai([entry("claude", "Claude", .done), entry("codex", "Codex", .done)]).line, "すべて認証済み", "旧本体（404）は1行のClaudeで従来どおり")
    }

    /// a451: a CLI that is not installed counts in 要対応 and opens the AI's own screen; an install that is running does not.
    func testNotInstalledCountsInTheAttentionBandAndInstallingDoesNot() throws {
        func install(_ state: String) throws -> CLIInstall {
            try JSONDecoder().decode(CLIInstall.self, from: Data(#"{"state":"\#(state)","version":null,"source":null,"busy":false,"lastError":null,"message":"m","action":"install","label":"最新版を入れる"}"#.utf8))
        }
        let missing = SettingsSummary.ai([entry("claude", "Claude", .done), entry("codex", "Codex", .notInstalled(try install("not_installed")))])
        XCTAssertEqual(missing.line, "Codexがまだ入っていません")
        XCTAssertEqual(missing.badge, "未インストール")
        XCTAssertTrue(missing.needsAttention)
        XCTAssertEqual(missing.attentionRoute, .authentication(harness: "codex", slot: nil))
        let failed = SettingsSummary.ai([entry("codex", "Codex", .notInstalled(try install("failed")))])
        XCTAssertEqual(failed.line, "Codexを入れられませんでした")
        XCTAssertTrue(failed.needsAttention)
        let running = SettingsSummary.ai([entry("codex", "Codex", .notInstalled(try install("installing")))])
        XCTAssertEqual(running.line, "Codexを入れています")
        XCTAssertFalse(running.needsAttention)
        let worst = SettingsSummary.ai([entry("codex", "Codex", .needsLogin), entry("cursor", "Cursor", .notInstalled(try install("not_installed")))])
        XCTAssertEqual(worst.line, "Cursorがまだ入っていません", "an unlogged AI is not counted")
    }

    func testAllDoneSaysAllAuthenticatedWithoutAttention() {
        let status = SettingsSummary.ai([entry("claude", "Claude 1つ目のアカウント", .done), entry("codex", "Codex", .done)])
        XCTAssertEqual(status.line, "すべて認証済み")
        XCTAssertEqual(status.badge, "認証済み")
        XCTAssertFalse(status.needsAttention)
    }

    func testWorstStageWinsAndNamesTheAccountAndLinksItsLoginScreen() {
        let status = SettingsSummary.ai([
            entry("claude", "Claude 1つ目のアカウント", .done),
            entry("claude", "Claude 2つ目のアカウント", .failed("x"), slot: "2nd"),
            entry("codex", "Codex", .waitingCode),
        ])
        XCTAssertEqual(status.line, "Claude 2つ目のアカウントの認証に失敗しました（ほか1件）")
        XCTAssertTrue(status.needsAttention)
        XCTAssertEqual(status.attentionRoute, .authentication(harness: "claude", slot: "2nd"))
    }

    func testUnloggedInAccountsNeverWarn() {
        let second = SettingsSummary.ai([
            entry("claude", "Claude 1つ目のアカウント", .done),
            entry("claude", "Claude 2つ目のアカウント", .needsLogin, slot: "2nd"),
        ])
        XCTAssertEqual(second.line, "すべて認証済み")
        XCTAssertFalse(second.needsAttention)
        XCTAssertNil(second.attentionRoute)
        let only = SettingsSummary.ai([entry("codex", "Codex", .needsLogin)])
        XCTAssertFalse(only.needsAttention)
        XCTAssertNotEqual(only.tone, .orange)
        XCTAssertNil(only.badge)
    }

    func testFailedOutranksNeedsLoginAndWaitingStaysOutOfTheBand() {
        let failed = SettingsSummary.ai([entry("a", "A", .needsLogin), entry("b", "B", .failed("x"))])
        XCTAssertEqual(failed.attentionRoute, .authentication(harness: "b", slot: nil))
        let waiting = SettingsSummary.ai([entry("a", "A", .done), entry("codex", "Codex", .waitingCode)])
        XCTAssertEqual(waiting.line, "Codexは認証コードの入力待ちです")
        XCTAssertFalse(waiting.needsAttention, "待ちは利用者が今まさに操作している途中で、要対応ではない")
    }

    func testUnreadableAIListIsUnknownNotUnauthenticated() {
        for entries in [nil, []] as [[AIAuthEntry]?] {
            let status = SettingsSummary.ai(entries)
            XCTAssertEqual(status.badge, "確認できません")
            XCTAssertTrue(status.needsAttention)
        }
        XCTAssertEqual(SettingsSummary.ai([entry("grok", "Grok", .unknown)]).line, "Grokの状態を確認できません")
    }

    // MARK: 通知の4状態

    func testNotificationStateDecision() {
        typealias S = NotificationState
        XCTAssertEqual(S.decide(serverEnabled: false, authorization: .authorized, registered: true), .serverOff, "サーバーで無効が最優先")
        XCTAssertEqual(S.decide(serverEnabled: true, authorization: .denied, registered: false), .osOff)
        XCTAssertEqual(S.decide(serverEnabled: true, authorization: .denied, registered: true), .osOff)
        XCTAssertEqual(S.decide(serverEnabled: true, authorization: .authorized, registered: false), .unregistered)
        XCTAssertEqual(S.decide(serverEnabled: true, authorization: .authorized, registered: true), .registered)
        XCTAssertEqual(S.decide(serverEnabled: true, authorization: nil, registered: false), .unregistered, "OSの答えを読む前はオフと言わない")
        XCTAssertEqual(S.decide(serverEnabled: true, authorization: .notDetermined, registered: false), .unregistered, "未決定は「受け取る」で許可を求める")
    }

    func testNotificationBadgesFollowTheFourStatesAndAFailureIsOnlyOnUnregistered() {
        XCTAssertEqual(SettingsSummary.notifications(.serverOff).badge, "サーバーで無効")
        XCTAssertEqual(SettingsSummary.notifications(.osOff).badge, "OSでオフ")
        XCTAssertEqual(SettingsSummary.notifications(.unregistered).badge, "未登録")
        XCTAssertEqual(SettingsSummary.notifications(.registered).badge, "届きます")
        let failed = SettingsSummary.notifications(.unregistered, failed: true)
        XCTAssertEqual(failed.badge, "失敗")
        XCTAssertTrue(failed.needsAttention)
        XCTAssertEqual(SettingsSummary.notifications(.registered, failed: true).badge, "届きます")
    }

    // MARK: 端末・1Password・その他

    func testTerminalsCountAndMissingKeys() throws {
        var withKey = Terminal(terminalId: "a"); withKey.keysRouteAvailable = true; withKey.sshKeyConfigured = true
        var noKey = Terminal(terminalId: "b"); noKey.keysRouteAvailable = true
        var oldBody = Terminal(terminalId: "c")   // no key states: the configured flag decides
        let all = SettingsSummary.terminals(.supported([withKey, noKey, oldBody]))
        XCTAssertEqual(all.line, "3台・鍵が未設定の端末が2台")
        XCTAssertEqual(all.badge, "未設定")
        oldBody.sshKeyConfigured = true
        XCTAssertEqual(SettingsSummary.terminals(.supported([withKey, oldBody])).line, "2台")
        XCTAssertEqual(SettingsSummary.terminals(.supported([withKey, oldBody])).badge, "設定済み")
        XCTAssertEqual(SettingsSummary.terminals(.supported([])).badge, "未設定")
        XCTAssertNil(SettingsSummary.terminals(.unsupported).badge, "端末の登録が無い旧本体は旧来の1行")
        XCTAssertTrue(SettingsSummary.terminals(.failed("x")).needsAttention)
    }

    func testOnePasswordStates() throws {
        func setting(_ json: String) throws -> FeatureSetting { try JSONDecoder().decode(FeatureSetting.self, from: Data(json.utf8)) }
        let off = try setting(#"{"id":"onePassword","title":"1Password連携","enabled":false,"status":"unconfigured","fields":[]}"#)
        XCTAssertEqual(SettingsSummary.onePassword(off).badge, "未連携")
        let on = try setting(#"{"id":"onePassword","title":"1Password連携","enabled":true,"status":"enabled","fields":[],"connection":{"vaults":["A","B"],"sshKeys":2}}"#)
        XCTAssertEqual(SettingsSummary.onePassword(on).line, "保管庫2件・SSH鍵2件")
        let failed = try setting(#"{"id":"onePassword","title":"1Password連携","enabled":true,"status":"enabled","fields":[],"error":{"code":"X","message":"tokenが失効しました。"}}"#)
        XCTAssertEqual(SettingsSummary.onePassword(failed).line, "tokenが失効しました。")
        XCTAssertTrue(SettingsSummary.onePassword(failed).needsAttention)
        XCTAssertNil(SettingsSummary.onePassword(nil).badge, "データを返さない旧本体は旧来の1行")
    }

    func testSummaryAgentLineAndOldBody() {
        XCTAssertNil(SettingsSummary.summaryAgent(nil).badge)
        XCTAssertEqual(SettingsSummary.summaryAgent(BackgroundAgentRecord(revision: nil, selection: nil)).badge, "未設定")
        let chosen = BackgroundAgentRecord(revision: "r", selection: BackgroundAgentSelection(harness: "claude", model: "haiku", reasoningEffort: ""))
        XCTAssertEqual(SettingsSummary.summaryAgent(chosen).line, "Claude · haiku · CLIの既定")
        let withNames = try? JSONDecoder().decode(ModelsResponse.self, from: Data(#"{"models":{"claude":{"efforts":[],"models":[{"id":"haiku","efforts":["low"],"fast":false,"displayName":"Claude Haiku"}]}}}"#.utf8))
        XCTAssertEqual(SettingsSummary.summaryAgent(chosen, catalog: withNames?.models ?? [:]).line, "Claude · Claude Haiku · CLIの既定")
        let low = BackgroundAgentRecord(revision: "r", selection: BackgroundAgentSelection(harness: "codex", model: "x", reasoningEffort: "low"))
        XCTAssertEqual(SettingsSummary.summaryAgent(low).line, "Codex · x · 低")
    }

    func testStopAndRulesAndBillingLines() throws {
        XCTAssertNil(SettingsSummary.stop(nil, unreadable: false).badge)
        XCTAssertEqual(SettingsSummary.stop(nil, unreadable: true).badge, "確認できません")
        let stopped = try JSONDecoder().decode(AIControl.self, from: Data(#"{"paused":true,"state":"stopped","updatedAt":null,"unconfirmedBotIds":[],"commandsConfirmed":true,"error":null}"#.utf8))
        XCTAssertEqual(SettingsSummary.stop(stopped, unreadable: false).badge, "停止中")
        XCTAssertTrue(SettingsSummary.stop(stopped, unreadable: false).needsAttention)
        XCTAssertEqual(SettingsSummary.rules("", unreadable: false).badge, "未設定")
        XCTAssertEqual(SettingsSummary.rules("SECTION a\n  RULE a.x\n    DO: y\n  RULE a.z\n    DO: w", unreadable: false).line, "2件の決まり")
        XCTAssertEqual(SettingsSummary.rules("- 一つ目\n- 二つ目", unreadable: false).line, "2行の決まり")
        XCTAssertEqual(SettingsSummary.billing(.inactive).badge, "未設定")
        XCTAssertEqual(SettingsSummary.billing(.active).badge, "有効")
    }

    func testCanonicalSixSectionSettingsStructure() {
        XCTAssertEqual(
            SettingsPage.sections.map(\.title),
            ["あなたとチーム", "AIとメンバー", "通知と表示", "接続と外部連携", "サーバー管理", "アカウントと端末引き継ぎ", nil]
        )
        XCTAssertEqual(SettingsPage.sections[0].pages, [.profile, .rules, .ratchet, .jobTitles])
        XCTAssertEqual(SettingsPage.sections[1].pages, [.ai, .summary, .terminals])
        XCTAssertEqual(SettingsPage.sections[2].pages, [.notifications, .display])
        XCTAssertEqual(SettingsPage.sections[3].pages, [.connection, .integrations, .mcp])
        XCTAssertEqual(SettingsPage.sections[4].pages, [.update, .advanced])
        XCTAssertEqual(SettingsPage.sections[5].pages, [.billing, .about])
        XCTAssertEqual(SettingsPage.sections[6].pages, [.stop])
        XCTAssertEqual(SettingsPage.billing.title, "利用と課金・機種変更")
    }

    func testIntegrationsAndAdvancedSummariesExcludeRetiredWebPush() throws {
        func setting(_ id: String, _ title: String, _ status: String, enabled: Bool, error: String? = nil) throws -> FeatureSetting {
            let errJSON = error.map { #","error":{"code":"ERR","message":"\#($0)"}"# } ?? ""
            return try JSONDecoder().decode(FeatureSetting.self, from: Data(#"{"id":"\#(id)","title":"\#(title)","enabled":\#(enabled),"status":"\#(status)","fields":[]\#(errJSON)}"#.utf8))
        }
        let callBridge = try setting("callBridge", "CallBridge", "enabled", enabled: true)
        let webPush = try setting("webPush", "Web通知", "unconfigured", enabled: false)
        let diagnostics = try setting("diagnostics", "診断送信", "enabled", enabled: true)
        let custom = try setting("futureFeature", "将来の機能", "unconfigured", enabled: false)

        let integrations = SettingsSummary.integrations([callBridge, webPush])
        XCTAssertEqual(integrations.badge, "連携中")
        XCTAssertEqual(integrations.line, "CallBridgeを連携中")
        XCTAssertNil(SettingsSummary.integrations([]).badge)

        let advancedIDs = SettingsSummary.advancedFeatures(in: [callBridge, webPush, diagnostics, custom]).map(\.id)
        XCTAssertEqual(advancedIDs, ["diagnostics", "futureFeature"], "webPush is retired and placed features do not duplicate in advanced")

        let diagFailed = try setting("diagnostics", "診断送信", "enabled", enabled: true, error: "送信に失敗しました")
        let advStatus = SettingsSummary.advanced(exclusions: nil, settings: [diagFailed])
        XCTAssertTrue(advStatus.needsAttention)
        XCTAssertEqual(advStatus.attentionRoute, .page(.advanced))
    }

    func testUpdateBadgeAndAttention() {
        XCTAssertTrue(SettingsSummary.update(.available, title: "1つ更新できます").needsAttention)
        XCTAssertEqual(SettingsSummary.update(.upToDate, title: "すべて最新です").badge, "最新")
        XCTAssertTrue(SettingsSummary.update(.unreachable, title: "更新を確認できませんでした").needsAttention)
        XCTAssertFalse(SettingsSummary.update(.updating("x"), title: "更新しています").needsAttention)
    }

    // MARK: RULESの読み取り

    func testRulesTextIsReadAsSectionsRulesAndClauses() {
        let text = """
        RULES bellteam.common v1
        FORMAT
          SECTION <topic> groups rules.

        SECTION models
          # Which model to run on.
          RULE models.review
            WHEN: starting real work
            DO: review model, effort and fastMode
                with get_self.
            WHY: Fable is expensive.
          RULE models.default
            DEFAULT (codex): latest Sol at effort high.
        SECTION guards
          RULE guards.one
            NEVER: wait.
        """
        let document = UserRulesDocument.parse(text)
        XCTAssertEqual(document.sections.map(\.topic), ["models", "guards"])
        XCTAssertEqual(document.sections[0].note, "Which model to run on.")
        XCTAssertEqual(document.ruleCount, 3)
        XCTAssertTrue(document.plainLines.isEmpty, "format header lines are not rules or plain text")
        let review = document.sections[0].rules[0]
        XCTAssertEqual(review.id, "models.review")
        XCTAssertEqual(review.clauses.map(\.keyword), ["WHEN", "DO", "WHY"])
        XCTAssertEqual(review.clauses[1].text, "review model, effort and fastMode with get_self.", "an indented continuation joins its clause")
        XCTAssertEqual(review.clauses.map(\.label), ["いつ", "する", "理由"])
        let fallback = document.sections[0].rules[1].clauses[0]
        XCTAssertEqual(fallback.keyword, "DEFAULT (codex)")
        XCTAssertEqual(fallback.label, "既定 (codex)")
        XCTAssertEqual(document.sections[1].rules[0].clauses[0].label, "しない")
    }

    func testExceptAndInlineClausesAreSplitAndProhibitionsStayProhibitions() {
        let text = """
        SECTION specialists
          RULE specialists.once
            NEVER: repeat an audit already established.
          RULE specialists.root
            WHEN: a bug occurs
            DO: have Enikk find it.
            EXCEPT: a log already shows it.
          RULE specialists.inline
            WHEN: taking on work  DO: read docs first; NEVER: skip them
        """
        let document = UserRulesDocument.parse(text)
        XCTAssertEqual(document.sections.map(\.topic), ["specialists"])
        let once = document.sections[0].rules[0]
        XCTAssertEqual(once.clauses.map(\.keyword), ["NEVER"], "a NEVER-only rule keeps its NEVER clause")
        XCTAssertTrue(once.clauses[0].isProhibition)
        let root = document.sections[0].rules[1]
        XCTAssertEqual(root.clauses.map(\.keyword), ["WHEN", "DO", "EXCEPT"])
        XCTAssertEqual(root.clauses[1].text, "have Enikk find it.", "EXCEPT is not glued onto DO")
        XCTAssertEqual(root.clauses[2].label, "例外")
        let inline = document.sections[0].rules[2]
        XCTAssertEqual(inline.clauses.map(\.keyword), ["WHEN", "DO", "NEVER"])
        XCTAssertEqual(inline.clauses.map(\.text), ["taking on work", "read docs first", "skip them"])
    }

    func testPlainBulletsStayPlainAndEmptyIsEmpty() {
        let document = UserRulesDocument.parse("- 初期。\n- 次。\n")
        XCTAssertTrue(document.sections.isEmpty)
        XCTAssertEqual(document.plainLines, ["- 初期。", "- 次。"])
        XCTAssertEqual(document.ruleCount, 0)
        XCTAssertTrue(UserRulesDocument.parse("  \n").isEmpty)
    }

    func testRuleWithoutSectionGetsItsTopicFromItsId() {
        let document = UserRulesDocument.parse("RULE style.polite\n  PURPOSE: 丁寧に話す\n  MAY: くだけてよい")
        XCTAssertEqual(document.sections.map(\.topic), ["style"])
        XCTAssertEqual(document.sections[0].rules[0].clauses.map(\.label), ["目的", "してよい"])
    }
}

@MainActor
final class SettingsStage1Tests: XCTestCase {
    func testOnlyParentShowsApproval() {
        XCTAssertTrue(StoreAccountCard.showsApproval(role: .parent))
        XCTAssertFalse(StoreAccountCard.showsApproval(role: .child))
        XCTAssertFalse(StoreAccountCard.showsApproval(role: nil))
    }

    func testManualURLFollowsLanguage() {
        XCTAssertEqual(ServerInstallationGuide.manualURL(language: "ja").absoluteString, "https://bellteam.kitepon.dev/manual/getting-started/")
        XCTAssertEqual(ServerInstallationGuide.manualURL(language: "zh-Hans").absoluteString, "https://bellteam.kitepon.dev/zh-Hans/manual/getting-started/")
        XCTAssertEqual(ServerInstallationGuide.manualURL(language: "xx").absoluteString, "https://bellteam.kitepon.dev/en/manual/getting-started/")
    }

    /// Light mode: badge text on its own tint over the grouped background, and row text on it and on the selection.
    func testSettingsColorsReadAt45() {
        func rgb(_ color: Color) -> [CGFloat] {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            UIColor(color).resolvedColor(with: UITraitCollection(userInterfaceStyle: .light)).getRed(&r, green: &g, blue: &b, alpha: &a)
            return [r, g, b]
        }
        func luminance(_ c: [CGFloat]) -> CGFloat {
            let l = c.map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
            return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2]
        }
        func ratio(_ a: [CGFloat], _ b: [CGFloat]) -> CGFloat {
            let x = luminance(a), y = luminance(b)
            return (max(x, y) + 0.05) / (min(x, y) + 0.05)
        }
        let white: [CGFloat] = [1, 1, 1]
        let grouped: [CGFloat] = [242 / 255, 242 / 255, 247 / 255]
        for tone in [SettingsTone.gray, .green, .violet, .orange, .red] {
            let text = rgb(tone.color)
            let capsule = zip(text, white).map { $0 * 0.13 + $1 * 0.87 }
            XCTAssertGreaterThanOrEqual(ratio(text, capsule), 4.5, "badge \(tone)")
        }
        XCTAssertGreaterThanOrEqual(ratio(rgb(BellTheme.muted), grouped), 4.5)
        XCTAssertGreaterThanOrEqual(ratio(rgb(BellTheme.danger), grouped), 4.5)
        XCTAssertGreaterThanOrEqual(ratio(white, rgb(BellTheme.violet)), 4.5)
    }
}
