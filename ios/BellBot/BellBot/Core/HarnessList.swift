import Foundation

/// `GET /api/harnesses` (docs/architecture/app-harness-list.md). AppStore holds it; nil = no answer, so today's lists apply.
struct HarnessList: Decodable, Equatable {
    enum Use: String { case member, fallbackHome, fallbackTarget, background }

    struct Row: Decodable, Equatable {
        let id: String
        let name: String
        let uses: [String]
        /// nil: the app's rule of today.
        var planMode: Bool? = nil
    }

    /// In display order.
    let rows: [Row]

    private struct Lossy: Decodable {
        let row: Row?
        init(from decoder: Decoder) throws { row = try? Row(from: decoder) }
    }
    private enum CodingKeys: String, CodingKey { case harnesses }

    init(from decoder: Decoder) throws {
        rows = try decoder.container(keyedBy: CodingKeys.self).decode([Lossy].self, forKey: .harnesses).compactMap(\.row)
    }

    func row(_ id: String) -> Row? { rows.first { $0.id == id } }
    func ids(_ use: Use) -> [String] { rows.filter { $0.uses.contains(use.rawValue) }.map(\.id) }

    /// The app's own text for an id it knows, else the server's name, else the id.
    static func name(_ id: String, in list: HarnessList?) -> String {
        switch id {
        case "claude": "Claude"
        case "codex": "Codex"
        case "grok": "Grok"
        case "cursor": "Cursor"
        case "antigravity": "Antigravity"
        case "opencode": "OpenCode"
        case "gemini-web": "Gemini Web"
        default: list?.row(id)?.name ?? id
        }
    }

    /// A new choice keeps today's default unless the list does not offer it.
    static func preselected(_ id: String, use: Use, in list: HarnessList?) -> String {
        guard let offered = list?.ids(use), !offered.contains(id) else { return id }
        return offered.first ?? id
    }

    struct Option: Equatable, Identifiable {
        let id: String
        let name: String
        let retired: Bool
        var label: String { retired ? String(localized: "\(name)（終了）") : name }
    }

    /// The rows of a picker. The saved value stays selectable; only an id without a row is 「終了」.
    static func options(_ list: HarnessList?, use: Use, today: [String], saved: String) -> [Option] {
        let offered = list?.ids(use) ?? today
        let ids = saved.isEmpty || offered.contains(saved) ? offered : offered + [saved]
        return ids.map { id in
            Option(id: id, name: name(id, in: list),
                   retired: !offered.contains(id) && (list.map { $0.row(id) == nil } ?? true))
        }
    }
}
