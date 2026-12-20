import Foundation

/// The user rules text (`GET /api/user-rules`) read for display. The text itself stays the source of truth: this only splits the
/// RULES format (`SECTION <topic>`, `RULE <id>`, clause lines) so the settings page can show it as rules instead of one text block.
/// Several clauses on one line are split at `; KEYWORD:` or two spaces before `KEYWORD:` (the separators the rules text uses).
struct UserRulesDocument: Equatable {
    struct Clause: Equatable {
        /// The clause word as written, e.g. `DO`, `DEFAULT (codex)`.
        let keyword: String
        var text: String

        /// A prohibition: shown in red so it is never read as an instruction.
        var isProhibition: Bool { keyword == "NEVER" }

        /// The plain Japanese label of the clause word.
        var label: String {
            let word = keyword.split(separator: " ").first.map(String.init) ?? keyword
            let base: String
            switch word {
            case "YOU": base = String(localized: "あなたは")
            case "PURPOSE": base = String(localized: "目的")
            case "FACT": base = String(localized: "前提")
            case "WHEN": base = String(localized: "いつ")
            case "EXCEPT": base = String(localized: "例外")
            case "DO": base = String(localized: "する")
            case "MAY": base = String(localized: "してよい")
            case "NEVER": base = String(localized: "しない")
            case "WHY": base = String(localized: "理由")
            case "DEFAULT": base = String(localized: "既定")
            default: base = keyword
            }
            guard word == "DEFAULT", let open = keyword.firstIndex(of: "(") else { return base }
            return base + " " + keyword[open...]
        }
    }

    struct Rule: Equatable {
        let id: String
        var clauses: [Clause] = []

    }

    struct Section: Equatable {
        let topic: String
        var note: String?
        var rules: [Rule] = []
    }

    var sections: [Section] = []
    /// Lines outside the format, shown as written.
    var plainLines: [String] = []

    var ruleCount: Int { sections.reduce(0) { $0 + $1.rules.count } }
    var isEmpty: Bool { sections.isEmpty && plainLines.isEmpty }

    private static let clauseStart = try! NSRegularExpression(
        pattern: #"(?:^|;\s+|\s{2,})(PURPOSE|FACT|WHEN|DO|MAY|NEVER|EXCEPT|WHY|DEFAULT(?: \([^)]*\))?|YOU ARE):\s*"#)

    /// Every clause on one line; empty when the line does not start with a clause word.
    static func clauses(in line: String) -> [Clause] {
        let text = line as NSString
        let starts = clauseStart.matches(in: line, range: NSRange(location: 0, length: text.length))
        guard starts.first?.range.location == 0 else { return [] }
        return starts.enumerated().map { index, start in
            let end = index + 1 < starts.count ? starts[index + 1].range.location : text.length
            let body = text.substring(with: NSRange(location: start.range.upperBound, length: end - start.range.upperBound))
            return Clause(keyword: text.substring(with: start.range(at: 1)), text: body.trimmingCharacters(in: .whitespaces))
        }
    }

    static func parse(_ text: String) -> UserRulesDocument {
        var document = UserRulesDocument()
        var inRule = false
        var inContinuation = false
        // The format header's own `FORMAT` explanation (it quotes `SECTION <topic>`) runs until the first section or rule at column 0.
        var inFormat = false
        for raw in text.components(separatedBy: .newlines) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty { inContinuation = false; continue }
            if inFormat {
                if raw.hasPrefix("SECTION ") || raw.hasPrefix("RULE ") { inFormat = false } else { continue }
            } else if line == "FORMAT" && document.sections.isEmpty { inFormat = true; continue }
            if line.hasPrefix("SECTION ") {
                document.sections.append(Section(topic: String(line.dropFirst(8)).trimmingCharacters(in: .whitespaces)))
                inRule = false; inContinuation = false
                continue
            }
            if line.hasPrefix("RULE ") {
                let id = String(line.dropFirst(5)).trimmingCharacters(in: .whitespaces)
                if document.sections.isEmpty { document.sections.append(Section(topic: id.split(separator: ".").first.map(String.init) ?? "")) }
                document.sections[document.sections.count - 1].rules.append(Rule(id: id))
                inRule = true; inContinuation = false
                continue
            }
            if inRule, case let found = clauses(in: line), !found.isEmpty {
                let lastSection = document.sections.count - 1
                document.sections[lastSection].rules[document.sections[lastSection].rules.count - 1].clauses.append(contentsOf: found)
                inContinuation = true
                continue
            }
            // The format header line (`RULES … v1`) before the first section is not a rule.
            if document.sections.isEmpty && line.hasPrefix("RULES ") { continue }
            if line.hasPrefix("#") && inRule { continue }
            if line.hasPrefix("#") && !document.sections.isEmpty {
                let note = line.drop(while: { $0 == "#" || $0 == " " })
                let last = document.sections.count - 1
                document.sections[last].note = [document.sections[last].note, String(note)].compactMap { $0 }.joined(separator: " ")
                continue
            }
            if inRule && inContinuation && raw.first?.isWhitespace == true {
                let last = document.sections.count - 1
                let rule = document.sections[last].rules.count - 1
                let clause = document.sections[last].rules[rule].clauses.count - 1
                document.sections[last].rules[rule].clauses[clause].text += (document.sections[last].rules[rule].clauses[clause].text.isEmpty ? "" : " ") + line
                continue
            }
            document.plainLines.append(line)
            inContinuation = false
        }
        return document
    }
}

struct UserRulesResponse: Decodable { let text: String }
struct UserRulesRequest: Encodable { let text: String }
