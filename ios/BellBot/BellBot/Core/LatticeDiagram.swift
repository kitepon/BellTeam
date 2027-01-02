import Combine
import SwiftUI

// 工程表の「図面」のデータと移動（描画なし）。通信の形は docs/architecture/modules/diagram-view/app-contract.md。

// MARK: Wire

struct DiagramRelated: Decodable, Equatable, Identifiable {
    let id: String
    var title: String?
    var kind: String?
    var working: Bool?
    var marks: [String]?
}

struct DiagramTask: Decodable, Equatable, Identifiable {
    let id: String
    var title: String?
    var producer: String?
    var lane: String?
    var state: String?
    /// The owner rule of the chart (LatticeCard.owner).
    var owner: String? { LatticeCard(id: id, title: "", state: "", producer: producer, lane: lane).owner }
}

struct DiagramNode: Decodable, Equatable, Identifiable {
    let id: String
    var kind: String?
    var title: String?
    var note: String?
    let x: Double, y: Double, w: Double, h: Double
    var parent: String?
    var opens: String?
    var related: [DiagramRelated]?
    var tasks: [DiagramTask]?
    var working: Bool?
    var focus: Bool?
    var initial: Bool?
    var marks: [String]?

    var frame: CGRect { CGRect(x: x, y: y, width: w, height: h) }
    var hasList: Bool { !(related ?? []).isEmpty || !(tasks ?? []).isEmpty }
}

struct DiagramEdge: Decodable, Equatable, Identifiable {
    let id: String
    var from: String?
    var to: String?
    var label: String?
    var points: [[Double]]
    var working: Bool?
    var marks: [String]?
    var style: String?

    var line: [CGPoint] { points.compactMap { $0.count == 2 ? CGPoint(x: $0[0], y: $0[1]) : nil } }

    /// A label sits beside a level line, never on it: one longer than the line hid the line and its arrowhead.
    /// Of two lines over the same run in opposite directions, the leftward one is labelled below;
    /// lines that share a run and a direction stack their labels outwards.
    func labelOffset(in edges: [DiagramEdge]) -> CGFloat {
        let run = line
        guard run.count == 2, run[0].y == run[1].y else { return 0 }
        let below = run[1].x < run[0].x && edges.contains { $0.line == run.reversed() }
        let before = edges.prefix { $0.id != id }.count { $0.line == run }
        return (below ? 1 : -1) * (9 + 13 * CGFloat(before))
    }
}

struct Diagram: Decodable, Equatable {
    let id: String
    var kind: String?
    var title: String?
    var width: Double
    var height: Double
    var nodes: [DiagramNode]
    var edges: [DiagramEdge]
    var related: [DiagramRelated]?
    var tasks: [DiagramTask]?

    var hasList: Bool { !(related ?? []).isEmpty || !(tasks ?? []).isEmpty }
}

struct DiagramCrumb: Decodable, Equatable, Identifiable {
    let id: String
    var title: String?
}

struct DiagramSnapshot: Decodable, Equatable {
    static let schema = "bellteam.diagram-view.v1"
    let schema: String
    var epoch: String
    var version: Int
    var status: String
    var degraded: [String]?
    var path: [DiagramCrumb]?
    var diagram: Diagram?
}

struct DiagramChange: Decodable {
    let epoch: String
    let version: Int
    var degraded: [String]?
    var nodes: [DiagramNode]?
    var edges: [DiagramEdge]?
    var removedEdges: [String]?
    var removedNodes: [String]?
    var width: Double?
    var height: Double?
    var related: [DiagramRelated]?
    var tasks: [DiagramTask]?
}

extension DiagramSnapshot {
    /// false = the change does not follow this picture (other epoch or a gap): the stream is opened again.
    mutating func apply(_ change: DiagramChange) -> Bool {
        guard change.epoch == epoch, change.version == version + 1, var next = diagram else { return false }
        func merge<T: Identifiable>(_ old: [T], _ new: [T]) -> [T] where T.ID == String {
            var result = old
            for item in new {
                if let index = result.firstIndex(where: { $0.id == item.id }) { result[index] = item } else { result.append(item) }
            }
            return result
        }
        next.nodes = merge(next.nodes, change.nodes ?? [])
        next.edges = merge(next.edges, change.edges ?? [])
        let edges = Set(change.removedEdges ?? []), nodes = Set(change.removedNodes ?? [])
        next.edges.removeAll { edges.contains($0.id) }
        next.nodes.removeAll { nodes.contains($0.id) }
        if let width = change.width { next.width = width }
        if let height = change.height { next.height = height }
        if let related = change.related { next.related = related }
        if let tasks = change.tasks { next.tasks = tasks }
        diagram = next
        version = change.version
        if let degraded = change.degraded { self.degraded = degraded }
        return true
    }
}

/// The order of fill: removed, changed, planned. Unknown marks are ignored.
enum DiagramMark: String, CaseIterable {
    case removed, changed, planned

    static func of(_ marks: [String]?) -> [DiagramMark] { allCases.filter { (marks ?? []).contains($0.rawValue) } }

    var word: String {
        switch self {
        case .removed: String(localized: "削除")
        case .changed: String(localized: "変更")
        case .planned: String(localized: "変更予定")
        }
    }
    var symbol: String {
        switch self {
        case .removed: "minus.circle.fill"
        case .changed: "pencil.circle.fill"
        case .planned: "clock.fill"
        }
    }
    var color: Color {
        switch self {
        case .removed: BellTheme.warning
        case .changed: BellTheme.danger
        case .planned: BellTheme.headingBlue
        }
    }
}

// MARK: Way back

/// The zoom and position of one level, kept while the chart is open.
struct DiagramViewport: Equatable {
    var scale: CGFloat
    var offset: CGPoint

    /// Boxes stay readable on opening; zooming out still reaches the whole diagram.
    static let readableScale: CGFloat = 0.65

    static func fit(_ size: CGSize, in view: CGSize) -> CGFloat { min(1, view.width / size.width, view.height / size.height) }

    /// Where a diagram first opens: on the task's box, else at the top with the topmost box in sight.
    static func opening(_ size: CGSize, in view: CGSize, focus: CGRect?, top: CGRect?) -> DiagramViewport {
        let scale = min(1, max(fit(size, in: view), readableScale))
        // A side smaller than the view is centred by the scroll view's inset (a negative offset).
        func clamp(_ wanted: CGFloat, _ content: CGFloat, _ view: CGFloat) -> CGFloat {
            let inset = max(0, (view - content) / 2)
            return min(max(wanted, -inset), content - view + inset)
        }
        var wanted = CGPoint.zero
        if let focus {
            wanted = CGPoint(x: focus.midX * scale - view.width / 2, y: focus.midY * scale - view.height / 2)
        } else if let top, top.maxX * scale > view.width {
            wanted.x = top.midX * scale - view.width / 2
        }
        return DiagramViewport(scale: scale, offset: CGPoint(x: clamp(wanted.x, size.width * scale, view.width),
                                                             y: clamp(wanted.y, size.height * scale, view.height)))
    }
}

struct DiagramLevel: Equatable {
    let uid = UUID()
    /// nil = the server picks (the top diagram, or the task's module).
    var diagramId: String?
    var title: String?
    var viewport: DiagramViewport?
}

struct DiagramPath: Equatable {
    /// The card 「図面で見る」 was pressed on; nil for a visit from the tab.
    private(set) var task: String?
    private(set) var levels = [DiagramLevel()]

    var current: DiagramLevel { levels[levels.count - 1] }
    var previous: DiagramLevel? { levels.count > 1 ? levels[levels.count - 2] : nil }

    mutating func start(task: String?) {
        self.task = task
        levels = [DiagramLevel()]
    }

    mutating func open(_ diagramId: String, title: String?) { levels.append(DiagramLevel(diagramId: diagramId, title: title)) }

    mutating func keep(_ viewport: DiagramViewport, level: UUID) {
        if let index = levels.firstIndex(where: { $0.uid == level }) { levels[index].viewport = viewport }
    }

    mutating func name(_ title: String?) { levels[levels.count - 1].title = title }

    /// false = there is no level behind this one.
    @discardableResult
    mutating func back() -> Bool {
        guard levels.count > 1 else { return false }
        levels.removeLast()
        return true
    }

    /// The open diagram is gone: one level back; a visit's only level falls back to the top. The top itself is never gone.
    mutating func gone() {
        if !back(), current.diagramId != nil { levels = [DiagramLevel()] }
    }

    func streamPath(projectId: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        func q(_ value: String) -> String { value.addingPercentEncoding(withAllowedCharacters: allowed) ?? value }
        let query = [current.diagramId.map { "diagram=" + q($0) }, task.map { "task=" + q($0) }].compactMap { $0 }
        return "/api/lattice/charts/\(q(projectId))/diagram/events" + (query.isEmpty ? "" : "?" + query.joined(separator: "&"))
    }
}

// MARK: Stream

@MainActor
final class DiagramModel: ObservableObject {
    let projectId: String
    @Published private(set) var path = DiagramPath()
    @Published private(set) var snapshot: DiagramSnapshot?
    /// The body answers 503: the view says so and offers もう一度 while the tries go on.
    @Published private(set) var unavailable = false
    /// もう一度 and a change of level restart the view's read task.
    @Published private(set) var request = 0
    /// The chart stream's states and client rules (the contract: the apps reuse that client).
    private let machine = StateMachineRunner("lattice-chart-connection.machine.json")
    private var watch: AnyCancellable?
    private var shownLevel: UUID?
    private var lastByte = Date()

    var connection: LatticeChartModel.Connection { LatticeChartModel.Connection.allCases.first { machine.isIn($0.rawValue) }! }

    init(projectId: String) {
        self.projectId = projectId
        watch = machine.objectWillChange.sink { [weak self] in self?.objectWillChange.send() }
    }

    func start(task: String?) { move { $0.start(task: task) } }
    func open(_ diagramId: String, title: String?) { move { $0.open(diagramId, title: title) } }
    @discardableResult
    func back() -> Bool {
        guard path.previous != nil else { return false }
        move { $0.back() }
        return true
    }
    func retry() { request &+= 1 }
    func keep(_ viewport: DiagramViewport, level: UUID) { path.keep(viewport, level: level) }

    private func move(_ change: (inout DiagramPath) -> Void) {
        change(&path)
        snapshot = nil
        unavailable = false
        request &+= 1
    }

    private enum StreamError: Error { case silent, gap, gone }

    func receive(name: String?, data: Data) throws {
        switch name {
        case "snapshot":
            let next = try JSONDecoder().decode(DiagramSnapshot.self, from: data)
            guard next.schema == DiagramSnapshot.schema else { return }
            snapshot = next
            unavailable = false
            path.name(next.diagram?.title)
            machine.take("DATA")
        case "change":
            let change = try JSONDecoder().decode(DiagramChange.self, from: data)
            guard snapshot?.apply(change) == true else { throw StreamError.gap }
        case "gone":
            throw StreamError.gone
        default:
            break
        }
    }

    /// The one stream of the open diagram, while the view runs it.
    func run(api: BellAPI) async {
        var attempt = 0
        let level = path.current.uid
        // Another level starts from nothing; coming back to the same one keeps its picture while reconnecting.
        if shownLevel != level { snapshot = nil }
        shownLevel = level
        let url = path.streamPath(projectId: projectId)
        while !Task.isCancelled, level == path.current.uid {
            do {
                lastByte = Date()
                try await withThrowingTaskGroup(of: Void.self) { group in
                    group.addTask { [weak self] in
                        try await api.eventStream(path: url, onActivity: { [weak self] in
                            Task { @MainActor in self?.lastByte = Date() }
                        }, onEvent: { [weak self] name, data in
                            try await self?.receive(name: name, data: data)
                        })
                    }
                    group.addTask { [weak self] in
                        while true {
                            try await Task.sleep(for: .seconds(5))
                            guard let self else { return }
                            if await Date().timeIntervalSince(self.lastByte) > 35 { throw StreamError.silent }
                        }
                    }
                    _ = try await group.next()
                    group.cancelAll()
                }
            } catch is CancellationError {
                return
            } catch StreamError.gone {
                move { $0.gone() }
                return
            } catch BellAPIError.httpStatus(404, _, _) {
                // DIAGRAM_NOT_FOUND: like gone; for the top diagram, like empty.
                if path.current.diagramId != nil { move { $0.gone() }; return }
                snapshot = DiagramSnapshot(schema: DiagramSnapshot.schema, epoch: "", version: 0, status: "empty")
                machine.take("DATA")
                return
            } catch let error where BellAPIError.isAuthenticationError(error) {
                machine.take("SIGN_IN")
                return
            } catch BellAPIError.httpStatus(503, _, _) {
                unavailable = true
            } catch {}
            if Task.isCancelled { return }
            if connection == .live { attempt = 0 }
            machine.take("LOST")
            try? await Task.sleep(for: .seconds(min(30, pow(2, Double(attempt))) * Double.random(in: 0.8...1.2)))
            attempt += 1
        }
    }
}
