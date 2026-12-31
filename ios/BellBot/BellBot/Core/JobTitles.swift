import Foundation

// d01 job-titles contract (docs/architecture/modules/members/job-titles.md). The server computes diff and affectedBots; the client never diffs.

struct JobTitleRef: Codable, Equatable, Hashable { let id: String; let name: String }

struct JobTitle: Decodable, Identifiable, Equatable { let id: String; let name: String; let rules: String }

struct JobTitlesResponse: Decodable { let version: Int; let titles: [JobTitle] }

extension [JobTitle] {
    /// The default a new member takes, "" when absent. Its name follows the app language (and the Owner can rename it), so only the id finds it.
    var generalId: String { first { $0.id == "general" }?.id ?? "" }
    /// Whether a save must send the choice ("" is None); `current` is the member's title, nil for a new member.
    func needsAssignment(_ choice: String, current: String?) -> Bool { choice != (current ?? generalId) }
}

struct JobTitleChange: Decodable, Equatable {
    let op: String
    var id: String? = nil
    var name: String? = nil
    var rules: String? = nil
    var botIds: [String]? = nil
    var jobTitleId: String? = nil
}

struct JobTitleAffectedBot: Decodable, Equatable, Identifiable {
    let id: String
    let name: String
    let from: JobTitleRef?
    let to: JobTitleRef?
}

/// One changed title in the server's diff; `id` is null for a title that does not exist yet. `lines` is the server's userRulesDiff text.
struct JobTitleDiffEntry: Decodable, Equatable {
    let op: String
    let id: String?
    let name: String
    let lines: String
}

struct JobTitleRequest: Decodable, Equatable, Identifiable {
    let id: String
    let requester: JobTitleRef
    let reason: String
    let baseVersion: Int
    let state: String
    let changes: [JobTitleChange]
    let diff: [JobTitleDiffEntry]
    let affectedBots: [JobTitleAffectedBot]
    let createdAt: String
    var isPending: Bool { state == "pending" }

    private enum CodingKeys: String, CodingKey { case id, requester, reason, baseVersion, state, changes, diff, affectedBots, createdAt }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        requester = try c.decode(JobTitleRef.self, forKey: .requester)
        reason = try c.decode(String.self, forKey: .reason)
        baseVersion = try c.decode(Int.self, forKey: .baseVersion)
        state = try c.decode(String.self, forKey: .state)
        changes = try c.decodeIfPresent([JobTitleChange].self, forKey: .changes) ?? []
        diff = try c.decodeIfPresent([JobTitleDiffEntry].self, forKey: .diff) ?? []
        affectedBots = try c.decodeIfPresent([JobTitleAffectedBot].self, forKey: .affectedBots) ?? []
        createdAt = try c.decode(String.self, forKey: .createdAt)
    }
}

/// POST /api/bots answers 201 {bot:{id,...}}.
struct CreatedBotResponse: Decodable {
    struct Created: Decodable { let id: String }
    let bot: Created
}

struct JobTitleRequestsResponse: Decodable { let requests: [JobTitleRequest] }

struct JobTitleWrite: Encodable { let name: String; let rules: String; let baseVersion: Int }

struct JobTitleDecision: Encodable { let ids: [String]; let decision: String }

struct JobTitleAssignment: Encodable { let jobTitleId: String }

/// One id of a bulk decision. A refused id has no ok key and carries error {code, status}; failures (bot writes after an approval) leave the master applied.
struct JobTitleDecisionResult: Decodable, Equatable {
    struct Failure: Decodable, Equatable { let code: String; let status: Int? }
    let id: String
    var state: String? = nil
    var error: Failure? = nil

    /// Shown to the user when any id of a bulk decision was refused; nil when all went through.
    static func failureText(_ results: [JobTitleDecisionResult]) -> String? {
        let failed = results.compactMap { r in r.error.map { "\(r.id): \($0.code)" } }
        return failed.isEmpty ? nil : failed.joined(separator: "\n")
    }
}

struct JobTitleDecisionsResponse: Decodable { let results: [JobTitleDecisionResult] }

extension BellAPI {
    func jobTitles() async throws -> JobTitlesResponse { try await get("/api/job-titles") }
    func jobTitleRequests() async throws -> [JobTitleRequest] {
        let response: JobTitleRequestsResponse = try await get("/api/job-title-requests?state=pending")
        return response.requests
    }
    func decideJobTitleRequest(_ id: String, approve: Bool) async throws {
        let _: EmptyJSON = try await post("/api/job-title-requests/\(id)/\(approve ? "approve" : "reject")", body: EmptyBody())
    }
    func decideJobTitleRequests(_ ids: [String], approve: Bool) async throws -> [JobTitleDecisionResult] {
        let response: JobTitleDecisionsResponse = try await post("/api/job-title-requests/decision", body: JobTitleDecision(ids: ids, decision: approve ? "approve" : "reject"))
        return response.results
    }
    func createJobTitle(name: String, rules: String, baseVersion: Int) async throws {
        let _: EmptyJSON = try await post("/api/job-titles", body: JobTitleWrite(name: name, rules: rules, baseVersion: baseVersion))
    }
    func updateJobTitle(_ id: String, name: String, rules: String, baseVersion: Int) async throws {
        let _: EmptyJSON = try await put("/api/job-titles/\(id)", body: JobTitleWrite(name: name, rules: rules, baseVersion: baseVersion))
    }
    func deleteJobTitle(_ id: String, baseVersion: Int) async throws { try await delete("/api/job-titles/\(id)?baseVersion=\(baseVersion)") }
    func assignJobTitle(botId: String, jobTitleId: String) async throws {
        let _: EmptyJSON = try await put("/api/bots/\(botId)/job-title", body: JobTitleAssignment(jobTitleId: jobTitleId))
    }
}

/// Any JSON body (the routes above answer with their own result shape; the client re-reads the lists instead of using it).
struct EmptyJSON: Decodable { init(from decoder: Decoder) throws {} }
