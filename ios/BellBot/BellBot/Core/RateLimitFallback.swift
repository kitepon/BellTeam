import Foundation

/// An open id: a server may name an AI this app does not know, and it is saved back unchanged.
struct RateLimitFallbackHarness: RawRepresentable, Hashable, Codable {
    let rawValue: String

    static let claude = Self(rawValue: "claude"), codex = Self(rawValue: "codex"), grok = Self(rawValue: "grok")
    static let cursor = Self(rawValue: "cursor"), antigravity = Self(rawValue: "antigravity")
    static let opencode = Self(rawValue: "opencode"), geminiWeb = Self(rawValue: "gemini-web")

    /// With the server's list: its rows for this step, and the saved AI. Without it: OpenCode and Gemini Web
    /// (a home only) are offered when /api/models lists them or when already chosen.
    static func choices(home: Bool, catalog: [String: HarnessModels], current: Self, list: HarnessList? = nil) -> [Self] {
        if let list {
            return HarnessList.options(list, use: home ? .fallbackHome : .fallbackTarget, today: [], saved: current.rawValue)
                .map { Self(rawValue: $0.id) }
        }
        return [claude, codex, grok, cursor, antigravity, opencode, geminiWeb].filter {
            let listed = catalog[$0.rawValue] != nil || current == $0
            return switch $0 {
            case .geminiWeb: home && listed
            case .opencode: listed
            default: true
            }
        }
    }

    func label(in list: HarnessList?) -> String { HarnessList.name(rawValue, in: list) }
}

struct RateLimitFallbackStep: Codable, Equatable {
    var harness: RateLimitFallbackHarness = .claude
    var model = ""
    var reasoningEffort: String?

    /// Today's default, or the first AI the server's list offers for this step.
    static func new(home: Bool, list: HarnessList?) -> Self {
        .init(harness: .init(rawValue: HarnessList.preselected("claude", use: home ? .fallbackHome : .fallbackTarget, in: list)))
    }
}

private extension RateLimitFallbackStep {
    // opencode-seat.md: the server skips a google/ target while the key switch is off; /api/models lists google/ models only while it is on.
    func isSkipped(in catalog: [String: HarnessModels]) -> Bool {
        harness == .opencode && model.hasPrefix("google/") && !catalog.isEmpty
            && catalog[harness.rawValue]?.models.contains { $0.id.hasPrefix("google/") } != true
    }

    func isLimited(in accounts: [HarnessAccounts]) -> Bool? {
        let account = accounts.first { $0.harness == harness.rawValue }
        if harness == .claude {
            guard let known = account?.knownLimited else { return nil }
            let lowerModel = model.lowercased()
            let family = ["fable", "opus", "sonnet", "haiku"].first { lowerModel.contains($0) }
            let match = known.first { $0.scope == family } ?? known.first { $0.scope == "all" }
            return match != nil
        }
        let scope: String? = switch harness {
        case .antigravity: !model.isEmpty && !model.hasPrefix("gemini-") ? "third_party" : nil
        // opencode-seat.md "Rate-limit fallback": one scope covers every model of a fuel.
        case .opencode: model.hasPrefix("google-ai-plan/") ? "trial" : model.hasPrefix("google/") ? "credit" : nil
        // Registry scope model:<name>, the version prefix removed (4-carbon -> model:carbon).
        case .geminiWeb: model.isEmpty || model == harness.rawValue ? nil : "model:" + model.replacing(/^[0-9]+-/, with: "")
        default: model
        }
        return account?.slots.contains { slot in
            slot.limits.contains {
                $0.scope == "all" || $0.scope == scope || (harness == .cursor && $0.scope == "other_models:\(model)")
            }
        } ?? false
    }
}

struct RateLimitFallbackPattern: Codable, Equatable {
    static let limit = 10
    static let stepLimit = 5
    var steps: [RateLimitFallbackStep] = [.init()]

    func activeStep(in accounts: [HarnessAccounts], catalog: [String: HarnessModels] = [:]) -> Int? {
        guard steps.first?.isLimited(in: accounts) == true else { return nil }
        for index in steps.indices.dropFirst() where !steps[index].isSkipped(in: catalog) {
            guard let limited = steps[index].isLimited(in: accounts) else { return nil }
            if !limited { return index }
        }
        return nil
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
