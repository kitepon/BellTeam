import Foundation

/// Old data (docs/architecture/modules/runtime/data-retention.md "Settings screen and HTTP"). The server owns every value.
struct RetentionPolicy: Codable, Equatable {
    var version = 1
    var mode = "delete"
    var destination: String?
    /// Only the kinds that act on this server; an app shows and sends only those.
    var days: [String: RetentionPeriod] = [:]

    enum CodingKeys: String, CodingKey { case version, mode, destination, days }

    /// `destination` is sent as null, never left out.
    func encode(to encoder: Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(version, forKey: .version)
        try values.encode(mode, forKey: .mode)
        try values.encode(destination, forKey: .destination)
        try values.encode(days, forKey: .days)
    }
}

/// A number of days, or "never" (nil).
struct RetentionPeriod: Codable, Hashable {
    let days: Int?
    static let choices: [RetentionPeriod] = [7, 14, 30, 90, 180, 365].map { RetentionPeriod(days: $0) } + [RetentionPeriod(days: nil)]

    init(days: Int?) { self.days = days }

    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if let number = try? value.decode(Int.self) { days = number }
        else if try value.decode(String.self) == "never" { days = nil }
        else { throw DecodingError.dataCorruptedError(in: value, debugDescription: "retention period") }
    }

    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        if let days { try value.encode(days) } else { try value.encode("never") }
    }

    var label: String { days.map { String(localized: "\($0)日") } ?? String(localized: "消さない") }
}

/// The groups of the period card: what the chosen mode does to each kind's data.
struct RetentionGroup: Equatable {
    enum Fate: Equatable { case moved, deletedWithoutCopy, deleted, untouched }
    let fate: Fate
    let kinds: [String]

    /// A kind the server does not send (an older server has no `throughline`) is left out, and so is an empty group.
    static func groups(deleting: Bool, days: [String: RetentionPeriod]) -> [RetentionGroup] {
        let layout: [(Fate, [String])] = deleting
            ? [(.deleted, ["chat", "transcripts", "lattice", "projects", "throughline"]), (.untouched, ["workdirs"])]
            : [(.moved, ["chat", "workdirs", "transcripts", "lattice"]), (.deletedWithoutCopy, ["projects", "throughline"])]
        return layout
            .map { RetentionGroup(fate: $0.0, kinds: $0.1.filter { days[$0] != nil }) }
            .filter { !$0.kinds.isEmpty }
    }
}

struct RetentionDestination: Decodable, Equatable {
    struct SignIn: Decodable, Equatable {
        let userCode: String
        let verificationUrl: String
        var expiresAt: String?
    }
    var ready: Bool
    var reason: String?
    var server: String?
    var port: Int?
    var share: String?
    var folder: String?
    var user: String?
    var signIn: SignIn?
}

struct RetentionStatus: Decodable, Equatable {
    struct Run: Decodable, Equatable {
        struct Failure: Decodable, Equatable { var kind: String? }
        var lastRunAt: String?
        var blocked: String?
        var removed: Int?
        var moved: Int?
        var failed: [Failure]?
    }
    /// nil: the saved file cannot be read; saving replaces it.
    var policy: RetentionPolicy?
    var destinations: [String: RetentionDestination] = [:]
    var lastRun: Run?
    var waiting: String?
}

struct RetentionNASRequest: Encodable {
    var kind = "nas"
    var server: String
    var port: Int?
    var share: String
    var folder: String
    var user: String
    var password: String
}

struct RetentionDriveRequest: Encodable { var kind = "drive" }

/// The closed reason list of the contract; anything else reads as a storage error.
enum RetentionReason {
    static func text(_ code: String) -> String {
        switch code {
        case "not_configured": String(localized: "保存先が設定されていません")
        case "unreachable": String(localized: "保存先につながりません")
        case "auth_failed": String(localized: "保存先のサインインに失敗しました")
        case "share_not_found": String(localized: "共有フォルダが見つかりません")
        case "marker_missing": String(localized: "設定した時の保存先と違います")
        case "sign_in_pending": String(localized: "サインインの完了を待っています")
        case "sign_in_denied": String(localized: "サインインが拒否されました")
        case "sign_in_expired": String(localized: "サインインの期限が切れました")
        case "destination_full": String(localized: "保存先の空きがありません")
        case "write_refused": String(localized: "保存先へ書き込めません")
        case "copy_mismatch": String(localized: "コピーの確認が合いませんでした")
        case "policy_unreadable": String(localized: "保存期間の設定を読めません")
        default: String(localized: "保存先でエラーが起きました")
        }
    }
}

private struct RetentionRefusal: Decodable { var error: String?; var reason: String?; var message: String? }

extension BellAPI {
    /// The status bodies of 422 carry the reason, which `post` would drop. nil = accepted.
    func setRetentionDestination<Body: Encodable>(_ body: Body) async throws -> String? {
        let (data, status, _) = try await loginResponse(path: "/api/retention/destination", method: "POST",
                                                        body: try JSONEncoder().encode(body), timeout: 90)
        if (200..<300).contains(status) { return nil }
        let refusal = try? JSONDecoder().decode(RetentionRefusal.self, from: data)
        if status == 401 { throw BellAPIError.unauthorized }
        if status == 422 { return RetentionReason.text(refusal?.reason ?? "failed") }
        throw BellAPIError.httpStatus(status, refusal?.message ?? refusal?.error)
    }
}
