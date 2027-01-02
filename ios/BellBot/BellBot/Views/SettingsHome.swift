import Combine
import SwiftUI

/// What the settings home knows about every item, read when settings opens, when the app returns to the foreground and on SSE.
/// Reuses the loaders the items already have (`refreshSettings`, `refreshTerminals`, `refreshAIControl`, `updates.refresh`);
/// only the AI logins and the rules text are read here, with the same GETs the AI list and the rules page use.
@MainActor
final class SettingsHomeState: ObservableObject {
    @Published private(set) var aiEntries: [AIAuthEntry]?
    /// The AI read has answered at least once (aiEntries is nil both before the first answer and after a failed one).
    @Published private(set) var aiAnswered = false
    @Published private(set) var harnessOptions: [String: HarnessAuthenticationOption] = [:]
    @Published private(set) var rulesText: String?
    @Published private(set) var rulesUnreadable = false
    /// Pending job-title requests; nil until read or after a failed read.
    @Published private(set) var jobTitleRequestCount: Int?
    /// 稼働中に数えない処理 (a64): nil until the first answer. No SSE carries it; read on open, foreground, page open and after a removal.
    @Published private(set) var exclusions: RunningExclusionsRead?
    private var exclusionsReads = 0
    /// 古いデータ: nil until read, and after a failed read.
    @Published private(set) var retention: RetentionStatus?
    /// A read has ended without an answer; before that the page is still loading.
    @Published private(set) var retentionFailed = false
    /// The entry exists unless the server said 404 or 503 (an older server); unknown until it answers.
    @Published private(set) var retentionOffered = false
    /// Model names for the 仕事の要約を書くAI line; empty until read (the line then shows the saved id).
    @Published private(set) var modelCatalog: [String: HarnessModels] = [:]
    private weak var store: AppStore?
    private var forwarding = Set<AnyCancellable>()
    private var reloading = false
    private var pendingFull: Bool?

    /// The nested stores publish on their own; the rows watch this object, so forward their changes.
    func attach(_ store: AppStore) {
        guard self.store !== store else { return }
        self.store = store
        forwarding = [
            store.updates.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() },
            store.billing.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() },
            BellNotifications.shared.objectWillChange.sink { [weak self] _ in self?.objectWillChange.send() },
            store.jobTitleChanges.sink { [weak self] in Task { await self?.loadJobTitleRequests() } },
        ]
    }

    /// Opening settings and returning to the foreground read everything; an event only re-reads what no event stream carries.
    func reload(full: Bool) async {
        if reloading { pendingFull = (pendingFull ?? false) || full; return }
        reloading = true
        defer { reloading = false }
        var next: Bool? = full
        while let full = next {
            pendingFull = nil
            await readAll(full: full)
            next = pendingFull
        }
    }

    private func readAll(full: Bool) async {
        guard let store else { return }
        async let ai: Void = loadAI()
        async let terminals: Void = store.refreshTerminals()
        if full {
            async let settings: Void = loadSettings()
            async let updates: Void = store.updates.refresh()
            async let control: Void = store.refreshAIControl()
            async let rules: Void = loadRules()
            async let exclusions: Void = loadExclusions()
            async let jobTitles: Void = loadJobTitleRequests()
            async let models: Void = loadModels()
            async let authorization: Void = BellNotifications.shared.refreshAuthorization()
            async let oldData: Void = loadRetention()
            _ = await (settings, updates, control, rules, exclusions, models, authorization, jobTitles, oldData)
        }
        _ = await (ai, terminals)
    }

    private func loadSettings() async {
        guard let store else { return }
        do { try await store.refreshSettings() }
        catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { store.api.diagnostics.report(error, path: "/api/settings", method: "GET", observation: .read(error, retainedData: !store.featureSettings.isEmpty)) }
    }

    /// Only for display names; a failure keeps the last names and is not shown (the editor reads the list itself and says so).
    private func loadModels() async {
        guard let store else { return }
        do {
            let response: ModelsResponse = try await store.api.get("/api/models")
            modelCatalog = response.models
        } catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { store.api.diagnostics.report(error, path: "/api/models", method: "GET", observation: .read(error, retainedData: !modelCatalog.isEmpty)) }
    }

    func loadJobTitleRequests() async {
        guard let store else { return }
        do { jobTitleRequestCount = try await store.api.jobTitleRequests().count }
        catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch { jobTitleRequestCount = nil }  // an older server has no job titles: the row keeps its calm line
    }

    func loadRetention() async {
        guard let store else { return }
        do {
            retention = try await store.api.get("/api/retention")
            retentionOffered = true
            retentionFailed = false
        } catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch BellAPIError.httpStatus(let status, _, _) where status == 404 || status == 503 {
            retention = nil
            retentionOffered = false
            retentionFailed = true
        } catch {
            retention = nil
            retentionOffered = true
            retentionFailed = true
            store.api.diagnostics.report(error, path: "/api/retention", method: "GET", observation: .read(error, retainedData: false))
        }
    }

    func loadRules() async {
        guard let store else { return }
        do {
            let response: UserRulesResponse = try await store.api.get("/api/user-rules")
            rulesText = response.text
            rulesUnreadable = false
        } catch is CancellationError { }
        catch let error where BellAPIError.isAuthenticationError(error) { store.requireLogin(for: error) }
        catch {
            rulesUnreadable = rulesText == nil
            store.api.diagnostics.report(error, path: "/api/user-rules", method: "GET", observation: .read(error, retainedData: rulesText != nil))
        }
    }

    func loadExclusions() async {
        guard let store else { return }
        await loadExclusions { try await store.api.get("/api/running-exclusions") }
    }

    /// Reads run independently (settings open, foreground, page open, after a removal). Only the newest read's answer,
    /// success or failure, is kept: an older read finishing late would bring back an entry the Owner just removed.
    func loadExclusions(_ read: () async throws -> RunningExclusions) async {
        exclusionsReads += 1
        let token = exclusionsReads
        let result: Result<RunningExclusions, Error>
        do { result = .success(try await read()) } catch { result = .failure(error) }
        guard token == exclusionsReads else { return }
        switch result {
        case .success(let list): exclusions = .listed(list)
        case .failure(let error):
            if error is CancellationError { return }
            if BellAPIError.isAuthenticationError(error) { store?.requireLogin(for: error); return }
            exclusions = RunningExclusionsRead.failure(error)
            if exclusions == .unreadable {
                store?.api.diagnostics.report(error, path: "/api/running-exclusions", method: "GET", observation: .read(error, retainedData: false))
            }
        }
    }

    func rulesSaved(_ text: String) {
        rulesText = text
        rulesUnreadable = false
    }

    /// Every harness, and Claude's accounts when /api/accounts lists them; each login read with its own GET like the AI list does.
    private func loadAI() async {
        guard let store else { return }
        struct Target { let option: HarnessAuthenticationOption; let slot: String?; let name: String; let signedOut: Bool; let label: String?; let limitLine: String? }
        do {
            async let listRead: HarnessAuthenticationsResponse = store.api.get("/api/harness-auth")
            async let accountsRead: HarnessAccountsResponse = store.api.get("/api/accounts")
            let list = try await listRead
            var claude: HarnessAccounts?
            var antigravity: HarnessAccounts?
            var accounts = ClaudeAccountsRead.listed
            do {
                let response = try await accountsRead
                claude = response.harnesses.first { $0.harness == "claude" }
                antigravity = response.harnesses.first { $0.harness == "antigravity" }
            } catch is CancellationError { throw CancellationError() }
            catch let error where BellAPIError.isAuthenticationError(error) { throw error }
            catch {
                // 404 = an older server (Claude is one login). Anything else stays visible as 確認できません.
                accounts = ClaudeAccountsRead.failure(error)
                if accounts == .unreadable { store.api.diagnostics.report(error, path: "/api/accounts", method: "GET", observation: .read(error, retainedData: false)) }
            }
            var targets: [Target] = []
            for option in list.harnesses {
                // Not installed (the server's own state): one entry for the AI, since the install is per AI and its login cannot run.
                if option.id == "claude", let claude, option.install?.isMissing != true {
                    for slot in claude.slots {
                        targets.append(Target(option: option, slot: slot.slot == "1st" ? nil : slot.slot,
                                              name: "\(option.name) \(AccountText.slotName(slot.slot))", signedOut: slot.signedOutAt != nil, label: slot.label, limitLine: claude.limitLine(for: slot)))
                    }
                } else {
                    let limitLine = option.id == "antigravity" ? antigravity.flatMap { account in account.slots.first.flatMap { account.limitLine(for: $0) } } : nil
                    targets.append(Target(option: option, slot: nil, name: option.name, signedOut: false, label: nil, limitLine: limitLine))
                }
            }
            // The row order is fixed first; each login then fills its own place as it arrives (requests-and-auth.md).
            let previous = aiEntries?.filter { $0 != ClaudeAccountsRead.unreadableEntry } ?? []
            var entries: [AIAuthEntry] = []
            var reads: [(index: Int, path: String, install: CLIInstall?, signedOut: Bool)] = []
            for target in targets {
                var progress = previous.first { $0.harnessID == target.option.id && $0.slot == target.slot }?.progress ?? .checking
                if let login = target.option.login {
                    progress = AuthenticationProgress(login: login)
                } else if let install = target.option.install, install.isMissing {
                    progress = .notInstalled(install)
                } else {
                    let path = "/api/harness-auth/\(target.option.id)" + (target.slot == "2nd" ? "?slot=2nd" : "")
                    reads.append((entries.count, path, target.option.install, target.signedOut))
                }
                entries.append(AIAuthEntry(harnessID: target.option.id, name: target.name, slot: target.slot, progress: progress,
                                           accountLabel: target.label, limitLine: target.limitLine, signedOut: target.signedOut))
            }
            if accounts == .unreadable && list.harnesses.contains(where: { $0.id == "claude" }) { entries.append(ClaudeAccountsRead.unreadableEntry) }
            harnessOptions = Dictionary(list.harnesses.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            aiEntries = entries
            aiAnswered = true
            let api = store.api
            try await withThrowingTaskGroup(of: (Int, AuthenticationProgress).self) { group in
                for read in reads {
                    group.addTask { @MainActor in
                        do {
                            let response: HarnessAuthenticationResponse = try await api.get(read.path)
                            return (read.index, AuthenticationProgress(response.auth, install: read.install, loaded: true, signedOut: read.signedOut))
                        } catch is CancellationError { throw CancellationError() }
                        catch let error where BellAPIError.isAuthenticationError(error) { throw error }
                        catch {
                            api.diagnostics.report(error, path: "/api/harness-auth", method: "GET", observation: .read(error, retainedData: false))
                            return (read.index, .unknown)
                        }
                    }
                }
                for try await (index, progress) in group {
                    entries[index].progress = progress
                    aiEntries = entries
                }
            }
        } catch is CancellationError {
        } catch let error where BellAPIError.isAuthenticationError(error) {
            store.requireLogin(for: error)
        } catch {
            aiEntries = nil
            aiAnswered = true
            store.api.diagnostics.report(error, path: "/api/harness-auth", method: "GET", observation: .read(error, retainedData: false))
        }
    }

    // MARK: Status per item

    var notificationState: NotificationState {
        guard let store else { return .serverOff }
        let notifications = BellNotifications.shared
        return .decide(serverEnabled: store.notificationsEnabled, authorization: notifications.authorization, registered: notifications.registered)
    }

    /// nil: nothing live for this page (profile and normal display show their own value).
    func status(for page: SettingsPage, store: AppStore) -> SettingsStatus? {
        switch page {
        case .profile: return nil
        case .ai: return aiAnswered ? SettingsSummary.ai(aiEntries) : SettingsStatus(line: page.detail)
        case .summary:
            if let errorStatus = SettingsSummary.featureError(store.featureSettings.first { $0.id == "routing" }, page: .summary) { return errorStatus }
            return SettingsSummary.summaryAgent(store.backgroundAgent, catalog: modelCatalog, harnesses: store.harnessList)
        case .terminals: return SettingsSummary.terminals(store.terminals.state)
        case .integrations: return SettingsSummary.integrations(store.featureSettings)
        case .notifications:
            let notifications = BellNotifications.shared
            let base = SettingsSummary.notifications(notificationState, failed: notifications.failure != nil)
            if base.needsAttention { return base }
            if let errorStatus = SettingsSummary.featureError(store.featureSettings.first { $0.id == "notifications" }, page: .notifications) { return errorStatus }
            return base
        case .display:
            if let errorStatus = SettingsSummary.featureError(store.featureSettings.first { $0.id == "thinkingDisplay" }, page: .display) { return errorStatus }
            return nil
        case .rules: return SettingsSummary.rules(rulesText, unreadable: rulesUnreadable)
        case .ratchet, .mcp: return SettingsStatus(line: page.detail)
        case .retention:
            guard let blocked = retention?.lastRun?.blocked else { return SettingsStatus(line: page.detail) }
            return SettingsStatus(line: String(localized: "何も消していません。理由: \(RetentionReason.text(blocked))。ただし認証の監査記録は90日で消えます。"),
                                  badge: String(localized: "確認できません"), tone: .orange, needsAttention: true)
        case .jobTitles:
            guard let count = jobTitleRequestCount, count > 0 else { return SettingsStatus(line: page.detail) }
            return SettingsStatus(line: String(localized: "\(count)件"), badge: String(localized: "承認待ち"), tone: .orange, needsAttention: true, attentionRoute: .page(.jobTitles))
        case .advanced: return SettingsSummary.advanced(exclusions: exclusions, settings: store.featureSettings)
        case .connection:
            if let errorStatus = SettingsSummary.featureError(store.featureSettings.first { $0.id == "cloudflare" }, page: .connection) { return errorStatus }
            return SettingsStatus(line: store.serverURL?.host ?? String(localized: "未設定"))
        case .billing: return SettingsSummary.billing(store.billing.presentation)
        case .update:
            let content = UpdateContent(updates: store.updates)
            return SettingsSummary.update(content.status, title: content.heroText.1)
        case .about: return SettingsStatus(line: SettingsPage.versionText)
        case .stop: return SettingsSummary.stop(store.aiControl, unreadable: store.aiControlError != nil)
        }
    }

    func offers(_ page: SettingsPage) -> Bool { page != .retention || retentionOffered }

    struct Attention: Identifiable {
        let page: SettingsPage
        let status: SettingsStatus
        var id: SettingsPage { page }
        var route: SettingsRoute { status.attentionRoute ?? .page(page) }
    }

    /// 要対応: every item in a failed, re-login, unreadable, update-available or stopped state, in list order.
    func attention(store: AppStore) -> [Attention] {
        SettingsPage.sections.flatMap(\.pages).compactMap { page in
            guard let status = status(for: page, store: store), status.needsAttention else { return nil }
            return Attention(page: page, status: status)
        }
    }
}
