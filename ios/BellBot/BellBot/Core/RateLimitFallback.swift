import Foundation

enum RateLimitFallbackHarness: String, CaseIterable, Codable {
    case claude, codex, grok, cursor, antigravity

    var label: String {
        switch self {
        case .claude: "Claude"
        case .codex: "Codex"
        case .grok: "Grok"
        case .cursor: "Cursor"
        case .antigravity: "Antigravity"
        }
    }
}

struct RateLimitFallbackStep: Codable, Equatable {
    var harness: RateLimitFallbackHarness = .claude
    var model = ""
    var reasoningEffort: String?
}

private extension RateLimitFallbackStep {
    func isLimited(in accounts: [HarnessAccounts]) -> Bool {
        guard let account = accounts.first(where: { $0.harness == harness.rawValue }) else { return false }
        let scope: String? = switch harness {
        case .claude: ["fable", "opus", "sonnet", "haiku"].first { model.lowercased().contains($0) }
        case .antigravity: !model.isEmpty && !model.hasPrefix("gemini-") ? "third_party" : nil
        case .codex, .grok, .cursor: model
        }
        func limited(_ slot: AccountSlot) -> Bool {
            slot.limits.contains {
                $0.scope == "all" || $0.scope == scope || (harness == .cursor && $0.scope == "other_models:\(model)")
            }
        }
        if harness != .claude { return account.slots.contains(where: limited) }
        let signedIn = account.slots.filter { $0.loggedIn == true }
        return !signedIn.isEmpty && signedIn.allSatisfy(limited)
    }
}

struct RateLimitFallbackPattern: Codable, Equatable {
    static let limit = 10
    static let stepLimit = 5
    var steps: [RateLimitFallbackStep] = [.init()]

    func activeStep(in accounts: [HarnessAccounts]) -> Int? {
        guard let home = steps.first, home.isLimited(in: accounts) else { return nil }
        return steps.indices.dropFirst().first { !steps[$0].isLimited(in: accounts) }
    }

    func problem(overlapping others: [Self]) -> String? {
        if let index = steps.firstIndex(where: { $0.model.isEmpty }) {
            return index == 0 ? String(localized: "普段使うモデルを選んでください。")
                : String(localized: "切り替え先 \(index) のモデルを選んでください。")
        }
        guard let home = steps.first else { return String(localized: "普段使うAIを選んでください。") }
        let overlaps = others.contains { pattern in
            guard let other = pattern.steps.first, home.harness == other.harness, home.model == other.model else { return false }
            return home.reasoningEffort == nil || other.reasoningEffort == nil || home.reasoningEffort == other.reasoningEffort
        }
        return overlaps ? String(localized: "普段使うAIの条件が別のパターンと重なっています。モデルか思考の深さを変更してください。") : nil
    }
}

struct RateLimitFallbackRecord: Decodable, Equatable {
    static let path = "/api/settings/rateLimitFallback"
    let revision: String?
    let patterns: [RateLimitFallbackPattern]
}

struct RateLimitFallbackResponse: Decodable {
    let rateLimitFallback: RateLimitFallbackRecord
}

struct RateLimitFallbackUpdate: Encodable {
    let expectedRevision: String?
    let patterns: [RateLimitFallbackPattern]

    func encode(to encoder: Encoder) throws {
        enum Key: String, CodingKey { case expectedRevision, patterns }
        var body = encoder.container(keyedBy: Key.self)
        try body.encode(expectedRevision, forKey: .expectedRevision)
        try body.encode(patterns, forKey: .patterns)
    }
}

struct RateLimitFallbackDraft {
    private(set) var saved: RateLimitFallbackRecord?
    private(set) var latest: RateLimitFallbackRecord?
    private(set) var needsReview = false
    var patterns: [RateLimitFallbackPattern] = []

    var edited: Bool { saved.map { $0.patterns != patterns } ?? false }

    var update: RateLimitFallbackUpdate? {
        guard edited, !needsReview, let saved else { return nil }
        return RateLimitFallbackUpdate(expectedRevision: saved.revision, patterns: patterns)
    }

    mutating func requireReview() {
        needsReview = true
        latest = nil
    }

    mutating func receive(_ record: RateLimitFallbackRecord) {
        if needsReview && record.patterns != patterns {
            latest = record
        } else {
            use(record)
        }
    }

    mutating func use(_ record: RateLimitFallbackRecord) {
        saved = record
        patterns = record.patterns
        needsReview = false
        latest = nil
    }

    mutating func keepDraft() {
        guard let latest else { return }
        saved = latest
        needsReview = false
        self.latest = nil
    }
}
