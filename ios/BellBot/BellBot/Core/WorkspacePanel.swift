import Foundation
import SwiftUI

/// workspace-panel client (workspace README): one 30 s ticket, exchanged by the server for the panel session.
private struct PanelTicketRequest: Encodable { let botId: String?; let roomId: String?; let path: String? }
private struct PanelTicket: Decodable { let openPath: String; let hostClose: Bool? }

/// The app's frame around the panel (workspace README "App frames"): `server` is the address the page was opened with.
enum WorkspacePanelFrame {
    static func hostsClose(_ url: URL) -> Bool {
        URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.contains { $0.name == "close" && $0.value == "1" } == true
    }

    /// The panel itself, drawing its own ×, so the app's header can go.
    static func isPanel(_ page: URL?, server: URL) -> Bool {
        guard let page else { return false }
        return path(of: page, server: server) == "/api/workspace/panel/" && hostsClose(page)
    }

    static func isClose(_ target: URL, server: URL) -> Bool { path(of: target, server: server) == "/api/workspace/panel/close" }

    private static func path(of url: URL, server: URL) -> String? {
        guard url.scheme == server.scheme, url.host == server.host, url.port == server.port else { return nil }
        return URLComponents(url: url, resolvingAgainstBaseURL: false)?.path
    }
}

extension BellAPI {
    /// The page address that opens the workspace panel. A room sends roomId (no botId): the server shows the members' tabs together (older servers ignore it).
    func workspacePanelURL(origin: URL, botId: String?, roomId: String? = nil, path: String?) async throws -> URL {
        let ticket: PanelTicket = try await post("/api/workspace/panel-ticket", body: PanelTicketRequest(botId: botId, roomId: roomId, path: path))
        guard var parts = URL(string: ticket.openPath, relativeTo: origin).flatMap({ URLComponents(url: $0, resolvingAgainstBaseURL: true) }) else { throw URLError(.badURL) }
        // A server that draws the × says so; this app can intercept it.
        if ticket.hostClose == true { parts.queryItems = (parts.queryItems ?? []) + [URLQueryItem(name: "close", value: "1")] }
        guard let url = parts.url else { throw URLError(.badURL) }
        return url
    }
}

/// Server file paths in a message become links that open the panel on that file.
enum WorkspacePathLinks {
    static let scheme = "bellworkspace"
    // shortcut: absolute = two or more segments; relative = at least one "/" and a known extension (so iOS/Mac or A/B never link). No spaces in names; upgrade if the server prints other path shapes.
    private static let pathPattern = try! NSRegularExpression(pattern: #"(?<![\p{L}\p{N}_/.:~\-\[(])(?:(?:/[\p{L}\p{N}_.@+\-]+){2,}|(?:[\p{L}\p{N}_@+\-][\p{L}\p{N}_.@+\-]*/)+[\p{L}\p{N}_@+\-][\p{L}\p{N}_.@+\-]*\.(?i:mdx?|mjs|cjs|jsx?|tsx?|json|swift|py|sh|ya?ml|toml|txt|html|css|go|rs|kt|java|cpp|sql|plist|xml|csv|log)(?![\p{L}\p{N}_]))"#)
    private static let codePattern = try! NSRegularExpression(pattern: "`([^`\\n]+)`")

    static func url(for path: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return "\(scheme)://open?path=\(path.addingPercentEncoding(withAllowedCharacters: allowed) ?? path)"
    }

    static func path(from url: URL) -> String? {
        // A file:/// link names a server path; url.path is already decoded and drops the #L10-L20 fragment.
        if url.isFileURL { return url.path.isEmpty ? nil : url.path }
        guard url.scheme == scheme else { return nil }
        return URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == "path" }?.value
    }

    private static let cache: NSCache<NSString, NSString> = {
        let cache = NSCache<NSString, NSString>()
        cache.countLimit = 4000
        cache.totalCostLimit = 8_000_000
        return cache
    }()

    /// `linkify` remembered per source, so the off-main prewarm pays for it and the row only looks it up.
    static func linked(_ source: String) -> String {
        if let hit = cache.object(forKey: source as NSString) { return hit as String }
        let result = linkify(source)
        cache.setObject(result as NSString, forKey: source as NSString, cost: result.utf8.count)
        return result
    }

    static func forget() { cache.removeAllObjects() }

    /// Fenced code stays as it is; inline code that is exactly a path becomes a link too.
    static func linkify(_ source: String) -> String {
        var fenced = false
        return source.split(separator: "\n", omittingEmptySubsequences: false).map { line -> String in
            if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") { fenced.toggle(); return String(line) }
            return fenced ? String(line) : linkifyLine(String(line))
        }.joined(separator: "\n")
    }

    private static func linkifyLine(_ line: String) -> String {
        let ns = line as NSString
        var out = "", cursor = 0
        for code in codePattern.matches(in: line, range: NSRange(location: 0, length: ns.length)) {
            out += linkifyText(ns.substring(with: NSRange(location: cursor, length: code.range.location - cursor)))
            let inner = ns.substring(with: code.range(at: 1))
            let whole = NSRange(location: 0, length: (inner as NSString).length)
            if pathPattern.firstMatch(in: inner, range: whole)?.range == whole {
                out += "[`\(inner)`](\(url(for: inner)))"
            } else {
                out += ns.substring(with: code.range)
            }
            cursor = code.range.location + code.range.length
        }
        return out + linkifyText(ns.substring(from: cursor))
    }

    private static func linkifyText(_ text: String) -> String {
        let ns = text as NSString
        var out = "", cursor = 0
        for match in pathPattern.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            var found = ns.substring(with: match.range)
            let trimmed = found.reversed().prefix { $0 == "." || $0 == "-" }.count
            found = String(found.dropLast(trimmed))
            out += ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            out += "[\(found)](\(url(for: found)))"
            cursor = match.range.location + found.utf16.count
        }
        return out + ns.substring(from: cursor)
    }
}

private struct OpenWorkspacePathKey: EnvironmentKey { static let defaultValue: ((String) -> Void)? = nil }
extension EnvironmentValues {
    /// Set by a conversation; MessageText links server paths only where this is set.
    var openWorkspacePath: ((String) -> Void)? {
        get { self[OpenWorkspacePathKey.self] }
        set { self[OpenWorkspacePathKey.self] = newValue }
    }
}
