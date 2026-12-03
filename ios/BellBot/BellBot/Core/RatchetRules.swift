import Foundation

/// 禁止ルール (Ratchet) as the web-gateway serves it (docs/architecture/modules/web/ratchet-rules-api.md).
/// The built-in rules are read-only; the custom text is the one editable value, saved whole with the hash it was read at.
struct RatchetRule: Decodable, Equatable {
    let id: String
    let level: String
    let when: String
    let say: String
    let fix: String
    let ok: [String]
    let bad: [String]

    private enum Keys: String, CodingKey { case id, level, when, say, fix, ok, bad }

    init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: Keys.self)
        id = try values.decode(String.self, forKey: .id)
        level = try values.decodeIfPresent(String.self, forKey: .level) ?? ""
        when = try values.decodeIfPresent(String.self, forKey: .when) ?? ""
        say = try values.decodeIfPresent(String.self, forKey: .say) ?? ""
        fix = try values.decodeIfPresent(String.self, forKey: .fix) ?? ""
        ok = try values.decodeIfPresent([String].self, forKey: .ok) ?? []
        bad = try values.decodeIfPresent([String].self, forKey: .bad) ?? []
    }

    /// The plain Japanese words of the level; an unknown word is shown as written.
    var levelLabel: String {
        switch level {
        case "shadow": String(localized: "記録だけ")
        case "warn": String(localized: "警告")
        case "enforce": String(localized: "止める")
        default: level
        }
    }

    var whenLabel: String {
        switch when {
        case "run": String(localized: "実行する時")
        case "write": String(localized: "書き込む時")
        case "read": String(localized: "読む時")
        default: when
        }
    }

    var tone: SettingsTone {
        switch level {
        case "enforce": .orange
        case "warn": .violet
        default: .gray
        }
    }
}

struct RatchetRulesSnapshot: Decodable, Equatable {
    struct Part: Decodable, Equatable {
        let text: String
        let rules: [RatchetRule]
        /// Only the custom part has one; the file missing is `none`.
        var hash: String?
    }

    let builtin: Part
    var custom: Part

    var expect: String { custom.hash ?? "none" }
}

struct RatchetRuleError: Decodable, Equatable, Identifiable {
    let code: String
    let line: Int?
    let message: String
    var id: String { "\(line ?? 0):\(code):\(message)" }

    /// 「3行目: …」 when the server names a line.
    var sentence: String {
        guard let line, line > 0 else { return message }
        return String(localized: "\(line)行目: \(message)")
    }
}

struct RatchetValidation: Decodable, Equatable {
    let ok: Bool
    let errors: [RatchetRuleError]
    let rules: [RatchetRule]
}

struct RatchetSaved: Decodable, Equatable {
    let hash: String
    let rules: [RatchetRule]
}

struct RatchetTextRequest: Encodable { let text: String }
struct RatchetSaveRequest: Encodable { let text: String; let expect: String }

enum RatchetSaveOutcome: Equatable {
    case saved(RatchetSaved)
    /// 409: the custom text changed after it was read. Nothing was written.
    case conflict
    /// 422: the text did not pass the check. Nothing was written.
    case invalid([RatchetRuleError])

    /// 200/409/422 are answers of the contract; any other status is an error of the request (the same words as every other settings write).
    static func read(status: Int, data: Data) throws -> RatchetSaveOutcome {
        let decoder = JSONDecoder()
        switch status {
        case 200..<300: return .saved(try decoder.decode(RatchetSaved.self, from: data))
        case 409: return .conflict
        case 422:
            struct Body: Decodable { let errors: [RatchetRuleError] }
            return .invalid(try decoder.decode(Body.self, from: data).errors)
        case 401: throw BellAPIError.unauthorized
        default:
            struct Body: Decodable { let error: String?; let message: String? }
            let body = try? decoder.decode(Body.self, from: data)
            throw BellAPIError.httpStatus(status, body?.message ?? body?.error)
        }
    }
}

extension BellAPI {
    func validateRatchetRules(_ text: String) async throws -> RatchetValidation {
        try await post("/api/ratchet-rules/validate", body: RatchetTextRequest(text: text))
    }

    /// PUT keeps the 409/422 bodies, which `put` would turn into a bare status error.
    func saveRatchetRules(text: String, expect: String) async throws -> RatchetSaveOutcome {
        let payload = try JSONEncoder().encode(RatchetSaveRequest(text: text, expect: expect))
        let (data, status, _) = try await loginResponse(path: "/api/ratchet-rules", method: "PUT", body: payload)
        return try RatchetSaveOutcome.read(status: status, data: data)
    }
}
