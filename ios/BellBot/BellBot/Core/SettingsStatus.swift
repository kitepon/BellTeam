import SwiftUI
import UserNotifications

// Live state of every settings item, as one line and one badge (docs/architecture/modules/apple/settings-user-flow.md §3).
// Pure functions from what the screens already loaded; no network and no view code here.

/// Where a tap on an 要対応 row, or a push inside the settings, goes.
enum SettingsRoute: Hashable {
    case page(SettingsPage)
    /// The login screen of one AI; `slot` is "2nd" for Claude's second account, nil otherwise (the first reads without a slot).
    case authentication(harness: String, slot: String?)
}

struct SettingsStatus: Equatable {
    var line: String
    /// nil: this item has no state to name (an old server that does not return its data, or a plain choice).
    var badge: String?
    var tone: SettingsTone = .gray
    /// 失敗 / 確認できません / 更新あり / 停止中: listed in the 要対応 band.
    var needsAttention = false
    var attentionRoute: SettingsRoute?
}

/// One AI login the home reads: every harness, and Claude's accounts when the server lists them.
/// How the settings home read /api/accounts. Only 404 means an older server (Claude is one login);
/// any other failure (5xx, network, a body it cannot decode) is unreadable and must show 確認できません, never 「すべて認証済み」.
enum ClaudeAccountsRead: Equatable {
    case listed, oldServer, unreadable

    static func failure(_ error: Error) -> ClaudeAccountsRead {
        if case BellAPIError.httpStatus(404, _, _) = error { return .oldServer }
        return .unreadable
    }

    /// The row the home adds when the account list could not be read; it opens the AIの認証 page.
    static var unreadableEntry: AIAuthEntry { AIAuthEntry(harnessID: "claude", name: String(localized: "Claudeのアカウント"), slot: nil, progress: .unknown) }
}

struct AIAuthEntry: Equatable {
    let harnessID: String
    let name: String
    let slot: String?
    var progress: AuthenticationProgress
    /// The account's e-mail label (Claude slots), shown only on its own login screen.
    var accountLabel: String? = nil
    var limitLine: String? = nil
    var signedOut = false
}

enum OSNotificationAuthorization: Equatable {
    case authorized, denied, notDetermined

    init(_ status: UNAuthorizationStatus) {
        switch status {
        case .authorized, .provisional, .ephemeral: self = .authorized
        case .denied: self = .denied
        default: self = .notDetermined
        }
    }
}

/// The notification page's one state: what the main button, the head line and the home badge follow.
enum NotificationState: Equatable {
    case serverOff, osOff, unregistered, registered

    /// - authorization: nil until the OS answered. An unanswered or undecided OS is not "off": the register button asks it.
    static func decide(serverEnabled: Bool, authorization: OSNotificationAuthorization?, registered: Bool) -> NotificationState {
        if !serverEnabled { return .serverOff }
        if authorization == .denied { return .osOff }
        return registered ? .registered : .unregistered
    }
}

enum SettingsSummary {
    // MARK: AIの認証

    /// The worst stage over all logins wins; failed and needsLogin first, done last.
    private static func severity(_ progress: AuthenticationProgress) -> Int {
        switch progress {
        case .done: 0
        case .checking: 1
        case .confirming, .sendingCode: 2
        case .waitingSite, .inTerminal: 3
        case .waitingCode: 4
        case .unknown: 5
        case .needsLogin: 6
        case .failed: 7
        case .notInstalled(let install): install.state == .installing ? 3 : 8
        }
    }

    static func ai(_ listed: [AIAuthEntry]?) -> SettingsStatus {
        guard let all = listed, !all.isEmpty else {
            return SettingsStatus(line: String(localized: "AIの認証の状態を確認できません"), badge: String(localized: "確認できません"), tone: .orange,
                                  needsAttention: true, attentionRoute: .page(.ai))
        }
        // Not every user subscribes to every AI (or Claude's 2nd account): a login that was never done is no warning here.
        // It stays on the AI page and its login screen; genuine failures and unreadable states below still warn.
        let entries = all.filter { $0.progress != .needsLogin }
        guard !entries.isEmpty else { return SettingsStatus(line: SettingsPage.ai.detail) }
        let worst = entries.max { severity($0.progress) < severity($1.progress) }!
        let others = entries.filter { $0.progress != .done }.count - (worst.progress == .done ? 0 : 1)
        let more = others > 0 ? String(localized: "（ほか\(others)件）") : ""
        let line: String
        switch worst.progress {
        case .done: line = String(localized: "すべて認証済み")
        case .checking: line = String(localized: "認証の状態を確認しています")
        case .confirming, .sendingCode: line = String(localized: "\(worst.name)の認証を確認しています\(more)")
        case .waitingSite, .inTerminal: line = String(localized: "\(worst.name)は公式サイトでの認証の途中です\(more)")
        case .waitingCode: line = String(localized: "\(worst.name)は認証コードの入力待ちです\(more)")
        case .unknown: line = String(localized: "\(worst.name)の状態を確認できません\(more)")
        case .needsLogin: line = ""  // filtered out above
        case .failed: line = String(localized: "\(worst.name)の認証に失敗しました\(more)")
        case .notInstalled(let install):
            switch install.state {
            case .installing: line = String(localized: "\(worst.name)を入れています\(more)")
            case .failed: line = String(localized: "\(worst.name)を入れられませんでした\(more)")
            default: line = String(localized: "\(worst.name)がまだ入っていません\(more)")
            }
        }
        let attention: Bool
        switch worst.progress {
        case .unknown, .failed: attention = true
        case .notInstalled(let install): attention = install.state != .installing
        default: attention = false
        }
        return SettingsStatus(line: line, badge: worst.progress.badge, tone: worst.progress.tone, needsAttention: attention,
                              attentionRoute: !attention ? nil : worst == ClaudeAccountsRead.unreadableEntry ? .page(.ai)
                                : .authentication(harness: worst.harnessID, slot: worst.slot))
    }

    // MARK: 外部連携（1Password・CallBridge）

    /// nil setting: the server does not return the item yet (or at all); the old calm line stays.
    static func onePassword(_ setting: FeatureSetting?) -> SettingsStatus {
        guard let setting else { return SettingsStatus(line: SettingsPage.integrations.detail) }
        let state = OnePasswordState(setting)
        switch state {
        case .connected:
            let line = setting.connection.map { String(localized: "保管庫\($0.vaults.count)件・SSH鍵\($0.sshKeys)件") } ?? String(localized: "つながっています")
            return SettingsStatus(line: line, badge: state.badgeText, tone: .green)
        case .off:
            return SettingsStatus(line: String(localized: "まだ連携していません"), badge: state.badgeText, tone: .gray)
        case .failed:
            return SettingsStatus(line: setting.error?.message ?? String(localized: "連携できませんでした"), badge: state.badgeText, tone: .orange,
                                  needsAttention: true, attentionRoute: .page(.integrations))
        }
    }

    static func integrations(_ settings: [FeatureSetting]) -> SettingsStatus {
        let onePass = settings.first { $0.id == "onePassword" }
        let callBridge = settings.first { $0.id == "callBridge" }
        let items = [onePass, callBridge].compactMap { $0 }
        guard !items.isEmpty else { return SettingsStatus(line: SettingsPage.integrations.detail) }
        if let onePass, OnePasswordState(onePass) == .failed { return onePassword(onePass) }
        if let callBridge, let error = callBridge.error {
            return SettingsStatus(line: error.message, badge: String(localized: "失敗"), tone: .orange,
                                  needsAttention: true, attentionRoute: .page(.integrations))
        }
        var active: [String] = []
        if let onePass, OnePasswordState(onePass) == .connected { active.append("1Password") }
        if let callBridge, callBridge.status == "enabled" { active.append(callBridge.title) }
        if !active.isEmpty {
            return SettingsStatus(line: String(localized: "\(active.listJoined(.dot))を連携中"), badge: String(localized: "連携中"), tone: .green)
        }
        return SettingsStatus(line: String(localized: "まだ連携していません"), badge: String(localized: "未連携"), tone: .gray)
    }

    /// Feature IDs already placed in their dedicated settings pages (or retired).
    static let placedFeatureIDs: Set<String> = ["onePassword", "routing", "notifications", "thinkingDisplay", "cloudflare", "callBridge", "diagnostics", "webPush", "openCodeCredit"]

    static func advancedFeatures(in settings: [FeatureSetting]) -> [FeatureSetting] {
        settings.filter { $0.id == "diagnostics" || !placedFeatureIDs.contains($0.id) }
    }

    static func advanced(exclusions: RunningExclusionsRead?, settings: [FeatureSetting]) -> SettingsStatus {
        let extras = advancedFeatures(in: settings)
        if let failed = extras.first(where: { $0.error != nil }) {
            return SettingsStatus(line: failed.error?.message ?? String(localized: "反映できていない機能があります"), badge: String(localized: "失敗"), tone: .orange,
                                  needsAttention: true, attentionRoute: .page(.advanced))
        }
        return runningExclusions(exclusions)
    }

    static func featureError(_ setting: FeatureSetting?, page: SettingsPage) -> SettingsStatus? {
        guard let error = setting?.error else { return nil }
        return SettingsStatus(line: error.message, badge: String(localized: "失敗"), tone: .orange,
                              needsAttention: true, attentionRoute: .page(page))
    }

    // MARK: 通知

    static func notifications(_ state: NotificationState, failed: Bool = false) -> SettingsStatus {
        switch state {
        case .serverOff: SettingsStatus(line: String(localized: "サーバーで無効です"), badge: String(localized: "無効"), tone: .gray)
        case .osOff: SettingsStatus(line: String(localized: "端末の通知がオフです"), badge: String(localized: "OSでオフ"), tone: .gray)
        case .unregistered where failed:
            SettingsStatus(line: String(localized: "登録できませんでした"), badge: String(localized: "失敗"), tone: .orange,
                           needsAttention: true, attentionRoute: .page(.notifications))
        case .unregistered: SettingsStatus(line: String(localized: "この端末に届きません"), badge: String(localized: "未登録"), tone: .violet)
        case .registered: SettingsStatus(line: String(localized: "この端末に届きます"), badge: String(localized: "届きます"), tone: .green)
        }
    }

    // MARK: 端末

    /// A key counts as missing when the server says so; an older body without key states falls back to its configured flag.
    static func sshKeyMissing(_ terminal: Terminal) -> Bool {
        switch terminal.key(.ssh) {
        case .missing: true
        case .unsupported: !terminal.sshKeyConfigured
        case .pending, .configured: false
        }
    }

    // shortcut: no reachability here until the server returns `lastCheck` per terminal (PR #1078); then add "つながらない端末" to the line and the band.
    static func terminals(_ state: TerminalDirectory.State) -> SettingsStatus {
        switch state {
        case .notLoaded, .unsupported: return SettingsStatus(line: SettingsPage.terminals.detail)
        case .failed:
            return SettingsStatus(line: String(localized: "端末の一覧を確認できません"), badge: String(localized: "確認できません"), tone: .orange,
                                  needsAttention: true, attentionRoute: .page(.terminals))
        case .supported(let list):
            if list.isEmpty { return SettingsStatus(line: String(localized: "まだ端末がありません"), badge: String(localized: "未設定"), tone: .gray) }
            let missing = list.filter(sshKeyMissing).count
            let count = String(localized: "\(list.count)台")
            return missing > 0
                ? SettingsStatus(line: String(localized: "\(list.count)台・鍵が未設定の端末が\(missing)台"), badge: String(localized: "未設定"), tone: .gray)
                : SettingsStatus(line: count, badge: String(localized: "設定済み"), tone: .green)
        }
    }

    // MARK: 仕事の要約を書くAI

    /// - catalog: the model list (`GET /api/models`) so the line says the model's display name; an id not in it is shown as is.
    static func summaryAgent(_ record: BackgroundAgentRecord?, catalog: [String: HarnessModels] = [:]) -> SettingsStatus {
        guard let record else { return SettingsStatus(line: SettingsPage.summary.detail) }
        guard let selection = record.selection else { return SettingsStatus(line: String(localized: "まだ選んでいません"), badge: String(localized: "未設定"), tone: .gray) }
        let name = backgroundAgentHarnesses.first { $0.0 == selection.harness }?.1 ?? selection.harness
        let model = catalog[selection.harness]?.models.first { $0.id == selection.model }?.label ?? selection.model
        return SettingsStatus(line: [name, model, EffortText.label(selection.reasoningEffort)].joined(separator: " · "), badge: String(localized: "設定済み"), tone: .green)
    }

    // MARK: アップデート

    static func update(_ status: UpdateContent.Status, title: String) -> SettingsStatus {
        switch status {
        case .loading, .unconfirmed: SettingsStatus(line: title, badge: String(localized: "確認中"), tone: .violet)
        case .updating: SettingsStatus(line: title, badge: String(localized: "更新中"), tone: .violet)
        case .available: SettingsStatus(line: title, badge: String(localized: "更新あり"), tone: .violet, needsAttention: true, attentionRoute: .page(.update))
        case .completed: SettingsStatus(line: title, badge: String(localized: "完了"), tone: .green)
        case .upToDate, .waiting: SettingsStatus(line: title, badge: String(localized: "最新"), tone: .green)
        case .failed: SettingsStatus(line: title, badge: String(localized: "失敗"), tone: .orange, needsAttention: true, attentionRoute: .page(.update))
        case .unreachable, .unknown:
            SettingsStatus(line: title, badge: String(localized: "確認できません"), tone: .orange, needsAttention: true, attentionRoute: .page(.update))
        }
    }

    // MARK: 全体停止

    static func stopSentence(_ state: AIControl.State) -> String {
        switch state {
        case .enabled: String(localized: "いまは全員が動ける状態です。")
        case .stopping: String(localized: "全員へ停止の指示を送っています。")
        case .stopped: String(localized: "全員へ停止の指示を送りました。OFFにすると、また依頼を受け付けます。")
        case .unconfirmed: String(localized: "止まったか確かめられませんでした。全体停止はONのままです。")
        }
    }

    /// - unreadable: a read failed and nothing is known; an unread control (still loading) keeps the calm line.
    static func stop(_ control: AIControl?, unreadable: Bool) -> SettingsStatus {
        guard let control else {
            return unreadable
                ? SettingsStatus(line: String(localized: "全体停止の状態を読み込めませんでした"), badge: String(localized: "確認できません"), tone: .orange,
                                 needsAttention: true, attentionRoute: .page(.stop))
                : SettingsStatus(line: SettingsPage.stop.detail)
        }
        let line = stopSentence(control.state)
        switch control.state {
        case .enabled: return SettingsStatus(line: line, badge: String(localized: "動作中"), tone: .green)
        case .stopping: return SettingsStatus(line: line, badge: String(localized: "確認中"), tone: .violet)
        case .stopped: return SettingsStatus(line: line, badge: String(localized: "停止中"), tone: .orange, needsAttention: true, attentionRoute: .page(.stop))
        case .unconfirmed:
            return SettingsStatus(line: line, badge: String(localized: "確認できません"), tone: .orange, needsAttention: true, attentionRoute: .page(.stop))
        }
    }

    // MARK: 利用と課金

    static func billing(_ presentation: SubscriptionPresentation) -> SettingsStatus {
        switch presentation {
        case .checking: return SettingsStatus(line: String(localized: "購読を確認中"), badge: String(localized: "確認中"), tone: .violet)
        case .active: return SettingsStatus(line: String(localized: "購読中です"), badge: String(localized: "有効"), tone: .green)
        case .inactive: return SettingsStatus(line: String(localized: "購読していません"), badge: String(localized: "未設定"), tone: .gray)
        }
    }

    // MARK: チームの決まり

    static func rules(_ text: String?, unreadable: Bool) -> SettingsStatus {
        guard let text else {
            return unreadable
                ? SettingsStatus(line: String(localized: "決まりを読み込めませんでした"), badge: String(localized: "確認できません"), tone: .orange,
                                 needsAttention: true, attentionRoute: .page(.rules))
                : SettingsStatus(line: SettingsPage.rules.detail)
        }
        let document = UserRulesDocument.parse(text)
        if document.isEmpty { return SettingsStatus(line: String(localized: "まだ決まりがありません"), badge: String(localized: "未設定"), tone: .gray) }
        let line = document.ruleCount > 0 ? String(localized: "\(document.ruleCount)件の決まり") : String(localized: "\(document.plainLines.count)行の決まり")
        return SettingsStatus(line: line, badge: String(localized: "設定済み"), tone: .green)
    }
}
