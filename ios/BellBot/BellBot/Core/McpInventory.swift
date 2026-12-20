import Foundation

/// MCP inventory as the server serves it (contract bellteam.mcp-inventory.v1; docs/architecture/modules/apple/settings-and-profile.md).
/// The server never returns env or header values, only their key names.
struct McpInventory: Decodable, Equatable {
    struct Item: Decodable, Equatable, Identifiable {
        let id: String
        let name: String
        let origin: String
        let editable: Bool
        let managedBy: String
        let transport: String
        let status: String
        let summary: String
        let envKeys: [String]
        let headerKeys: [String]

        private enum Keys: String, CodingKey { case id, name, origin, editable, managedBy, transport, status, summary, envKeys, headerKeys }

        init(from decoder: Decoder) throws {
            let values = try decoder.container(keyedBy: Keys.self)
            id = try values.decode(String.self, forKey: .id)
            name = try values.decodeIfPresent(String.self, forKey: .name) ?? id
            origin = try values.decodeIfPresent(String.self, forKey: .origin) ?? "personal"
            editable = try values.decodeIfPresent(Bool.self, forKey: .editable) ?? false
            managedBy = try values.decodeIfPresent(String.self, forKey: .managedBy) ?? ""
            transport = try values.decodeIfPresent(String.self, forKey: .transport) ?? ""
            status = try values.decodeIfPresent(String.self, forKey: .status) ?? ""
            summary = try values.decodeIfPresent(String.self, forKey: .summary) ?? ""
            envKeys = try values.decodeIfPresent([String].self, forKey: .envKeys) ?? []
            headerKeys = try values.decodeIfPresent([String].self, forKey: .headerKeys) ?? []
        }

        /// Why a personal row cannot be deleted here; nil for a commercial row and for one the Owner can delete.
        var sourceLabel: String? {
            switch managedBy {
            case "host_file": String(localized: "ホスト配置")
            case "cli_config": String(localized: "CLI直接登録")
            default: nil
            }
        }
    }

    struct Sync: Decodable, Equatable {
        let state: String
        let error: String?

        var failed: Bool { state == "apply_failed" }
    }

    let items: [Item]
    let sync: Sync

    var commercial: [Item] { items.filter { $0.origin == "commercial" } }
    var personal: [Item] { items.filter { $0.origin != "commercial" } }
}

/// The body of POST /api/mcp-servers. Nil fields are not sent.
struct McpAddRequest: Encodable, Equatable {
    let id: String
    let name: String
    let transport: String
    var command: String?
    var args: [String]?
    var url: String?
    var env: [String: String]?
    var headers: [String: String]?
}

/// The add form as typed text; `request()` turns it into the body or names the line that is wrong.
/// The server alone checks the id shape, reserved ids, loopback ports and reserved env keys.
struct McpAddForm: Equatable {
    var id = ""
    var name = ""
    var transport = "stdio"
    var command = ""
    /// One argument per line (an argument may hold spaces).
    var args = ""
    var url = ""
    /// One `KEY=value` per line.
    var env = ""
    /// One `Name: value` per line.
    var headers = ""

    enum Failure: Error, Equatable { case env(line: Int), header(line: Int) }

    var canSend: Bool {
        !id.trimmed.isEmpty && !name.trimmed.isEmpty && !(transport == "http" ? url : command).trimmed.isEmpty
    }

    func request() throws -> McpAddRequest {
        if transport == "http" {
            return McpAddRequest(id: id.trimmed, name: name.trimmed, transport: "http", url: url.trimmed,
                                 headers: try Self.pairs(headers, separator: ":") { .header(line: $0) })
        }
        let lines = args.split(whereSeparator: \.isNewline).map { $0.trimmed }.filter { !$0.isEmpty }
        return McpAddRequest(id: id.trimmed, name: name.trimmed, transport: "stdio", command: command.trimmed,
                             args: lines.isEmpty ? nil : lines, env: try Self.pairs(env, separator: "=") { .env(line: $0) })
    }

    private static func pairs(_ text: String, separator: Character, failure: (Int) -> Failure) throws -> [String: String]? {
        var result: [String: String] = [:]
        for (index, line) in text.split(whereSeparator: \.isNewline).enumerated() where !line.trimmed.isEmpty {
            guard let at = line.firstIndex(of: separator), !line[..<at].trimmed.isEmpty else { throw failure(index + 1) }
            result[line[..<at].trimmed] = line[line.index(after: at)...].trimmed
        }
        return result.isEmpty ? nil : result
    }
}

private extension StringProtocol {
    var trimmed: String { trimmingCharacters(in: .whitespaces) }
}

/// A write answered by the server: 2xx and the contract's rejections keep their body; any other status is an error of the request.
enum McpWriteOutcome: Equatable {
    case done
    /// 400/403/404/409/413/422: nothing was changed; the words say why.
    case rejected(String)

    static func read(status: Int, data: Data) throws -> McpWriteOutcome {
        struct Body: Decodable { let error: String?; let message: String? }
        let body = try? JSONDecoder().decode(Body.self, from: data)
        switch status {
        case 200..<300: return .done
        case 401: throw BellAPIError.unauthorized
        case 400, 403, 404, 409, 413, 422: return .rejected(words(code: body?.error, message: body?.message, status: status))
        default: throw BellAPIError.httpStatus(status, body?.message ?? body?.error)
        }
    }

    static func words(code: String?, message: String?, status: Int) -> String {
        switch code {
        case "MCP_ID_RESERVED": String(localized: "このIDは商用標準のMCPが使っています。別のIDにしてください。")
        case "MCP_ID_CONFLICT": String(localized: "同じIDのMCPがすでにあります。別のIDにしてください。")
        case "MCP_NOT_EDITABLE": String(localized: "このMCPは変更できません。")
        case "MCP_NOT_FOUND": String(localized: "このMCPはすでにありません。")
        case "MCP_INVENTORY_OWNER_REQUIRED": String(localized: "オーナーとしてログインした端末から操作してください。")
        default: message ?? code ?? "HTTP \(status)"
        }
    }
}

extension BellAPI {
    func addMcpServer(_ request: McpAddRequest) async throws -> McpWriteOutcome {
        try await mcpWrite(path: "/api/mcp-servers", method: "POST", body: try JSONEncoder().encode(request))
    }

    func deleteMcpServer(_ id: String) async throws -> McpWriteOutcome {
        try await mcpWrite(path: "/api/mcp-servers/\(id)", method: "DELETE", body: nil)
    }

    func resyncMcpServers() async throws -> McpWriteOutcome {
        try await mcpWrite(path: "/api/mcp-servers/sync", method: "POST", body: nil)
    }

    private func mcpWrite(path: String, method: String, body: Data?) async throws -> McpWriteOutcome {
        let (data, status, _) = try await loginResponse(path: path, method: method, body: body)
        return try McpWriteOutcome.read(status: status, data: data)
    }
}
