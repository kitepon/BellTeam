import Combine
import Foundation

// Runs a *.machine.json, the Swift form of src/diagrams/runner.mjs. It interprets the subset itself (SwiftXState cannot
// load a definition to run it) with XState 5's rules, and owns the timers, so a restart continues them.
// Contract: docs/architecture/modules/diagrams/README.md, "Public contract"; diagrams/traces must pass in every language.

/// A state name, or the regions of a state with their states.
indirect enum StateValue: Codable, Equatable {
    case leaf(String)
    case regions([String: StateValue])

    init(from decoder: Decoder) throws {
        let box = try decoder.singleValueContainer()
        if let name = try? box.decode(String.self) { self = .leaf(name) } else { self = .regions(try box.decode([String: StateValue].self)) }
    }
    func encode(to encoder: Encoder) throws {
        var box = encoder.singleValueContainer()
        switch self {
        case .leaf(let name): try box.encode(name)
        case .regions(let regions): try box.encode(regions)
        }
    }
}

/// What the owning feature stores.
struct StateMachineSave: Codable, Equatable {
    struct Timer: Codable, Equatable {
        var state: String
        var delay: Int64
        var dueAt: Int64
    }
    var id: String
    var version: String
    var value: StateValue
    var timers: [Timer]
}

@MainActor
protocol StateMachineClock {
    var now: Int64 { get }
    /// Returns the way to cancel the timer.
    func setTimer(milliseconds: Int64, _ run: @escaping @MainActor () -> Void) -> () -> Void
}

struct SystemStateMachineClock: StateMachineClock {
    var now: Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    func setTimer(milliseconds: Int64, _ run: @escaping @MainActor () -> Void) -> () -> Void {
        let task = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(milliseconds))
            if !Task.isCancelled { run() }
        }
        return { task.cancel() }
    }
}

struct StateMachineError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

@MainActor
final class StateMachineRunner: ObservableObject {
    typealias Event = [String: Any]
    typealias Guard = (Event, Any?) -> Bool
    typealias Action = (Event, Any?) throws -> Void

    private struct Call {
        let type: String
        let params: Any?
    }
    private struct Transition {
        let source: Node
        var target: Node?
        let targetName: String?
        let check: Call?
        let calls: [Call]
        let reenter: Bool
    }
    private final class Node {
        let key: String, id: String, order: Int
        weak var parent: Node?
        let type: String?
        var children: [Node] = []
        var initial: Node?
        var on: [(String, [Transition])] = []
        var after: [(Int64, [Transition])] = []
        var always: [Transition] = []
        var done: [Transition] = []
        var entry: [Call] = []
        var exit: [Call] = []
        init(key: String, id: String, order: Int, parent: Node?, type: String?) {
            (self.key, self.id, self.order, self.parent, self.type) = (key, id, order, parent, type)
        }
        var isParallel: Bool { type == "parallel" }
        var isCompound: Bool { !isParallel && !children.isEmpty }
        /// Nearest first, up to and without `limit`.
        func ancestors(upTo limit: Node? = nil) -> [Node] {
            var found: [Node] = []
            var node = parent
            while let current = node, current !== limit { found.append(current); node = current.parent }
            return found
        }
        func isDescendant(of other: Node) -> Bool { ancestors().contains { $0 === other } }
    }
    private enum Input {
        case start
        case named(String)
        case timer(String, Int64)
        case done(String)
    }
    private enum Effect {
        case arm(String, Int64)
        case cancel(String, Int64)
        case run(Call)
    }
    private struct Armed {
        let timer: StateMachineSave.Timer
        let token: Int
        let cancel: () -> Void
    }

    private let id: String
    private let version: String
    private let guards: [String: Guard]
    private let actions: [String: Action]
    private let clock: StateMachineClock
    private let onChange: (StateMachineSave) -> Void
    private var root: Node!
    private var byID: [String: Node] = [:]
    private var nodeCount = 0
    private var configuration: [Node] = []
    private var finished = false
    private var timers: [Armed] = []
    private var tokens = 0
    private var queue: [(Event, Input)] = []
    private var current: Event = ["type": "start"]
    private var busy = false
    private var stopped = false

    init(definition data: Data, guards: [String: Guard] = [:], actions: [String: Action] = [:],
         clock: StateMachineClock? = nil, saved: Data? = nil,
         migrate: ((StateMachineSave) -> StateMachineSave)? = nil,
         onChange: @escaping (StateMachineSave) -> Void = { _ in },
         onSaveRejected: (Data, String) -> Void = { _, _ in }) throws {
        let definition = try OrderedJSON.parse(data)
        let found = StateMachineDefinition.inspect(definition)
        let problems = found.problems
            + found.guards.filter { guards[$0] == nil }.map { "guard \"\($0)\" has no function" }
            + found.actions.filter { actions[$0] == nil }.map { "action \"\($0)\" has no function" }
        id = definition["id"]?.string ?? ""
        version = definition["version"]?.string ?? ""
        self.guards = guards
        self.actions = actions
        self.clock = clock ?? SystemStateMachineClock()
        self.onChange = onChange
        guard problems.isEmpty else { throw StateMachineError(message: "State machine \(id): \(problems.joined(separator: "; "))") }
        root = build(definition, key: id, path: id, parent: nil)
        try resolve(root)

        guard let saved else {
            try start()
            return
        }
        do { try restore(saved, migrate) }
        catch {
            let reason = error.localizedDescription
            try start()
            onSaveRejected(saved, reason)
        }
    }

    /// A machine file of the app, by its name with the ending. A missing or refused file is a build error, which StateMachineRunnerTests finds.
    convenience init(_ file: String) {
        let url = Bundle(for: StateMachineRunner.self).url(forResource: file, withExtension: nil)!
        try! self.init(definition: Data(contentsOf: url))
    }

    // MARK: ports

    var value: StateValue { valueOf(root) }

    /// `path` is a state as the definition nests it: "sending", or "operation.sending" in a region.
    func isIn(_ path: String) -> Bool { configuration.contains { $0.id == "\(id).\(path)" } }

    /// Sends the event and says whether the current state had a transition for it, so the caller keeps its own answer to one that had not.
    @discardableResult
    func take(_ type: String) -> Bool {
        current = ["type": type]
        guard !stopped, !finished, !select(.named(type)).isEmpty else { return false }
        do { try send(type) } catch { NSLog("State machine %@: %@", id, error.localizedDescription) }
        return true
    }

    func save() -> StateMachineSave {
        StateMachineSave(id: id, version: version, value: value, timers: timers.map(\.timer))
    }

    /// An event the state does not handle changes nothing. Throws the first error of an action, after every effect ran.
    func send(_ event: Event) throws {
        guard let type = event["type"] as? String else { throw StateMachineError(message: "State machine \(id): an event needs a type") }
        try send(event, .named(type))
    }
    func send(_ type: String) throws { try send(["type": type]) }

    func stop() {
        stopped = true
        timers.forEach { $0.cancel() }
        timers = []
    }

    // MARK: definition

    private func build(_ json: OrderedJSON, key: String, path: String, parent: Node?) -> Node {
        let node = Node(key: key, id: json["id"]?.string ?? path, order: nodeCount, parent: parent, type: json["type"]?.string)
        nodeCount += 1
        byID[node.id] = node
        func call(_ value: OrderedJSON) -> Call { Call(type: value["type"]?.string ?? "", params: value["params"]?.any) }
        func calls(_ value: OrderedJSON?) -> [Call] { (value?.list ?? []).map(call) }
        func transitions(_ value: OrderedJSON?) -> [Transition] {
            (value?.list ?? []).map {
                Transition(source: node, targetName: $0["target"]?.string, check: $0["guard"].map(call),
                           calls: calls($0["actions"]), reenter: ($0["reenter"]?.any as? Bool) ?? false)
            }
        }
        node.on = (json["on"]?.pairs ?? []).map { ($0.0, transitions($0.1)) }
        node.after = (json["after"]?.pairs ?? []).map { (Int64($0.0) ?? 0, transitions($0.1)) }
        node.always = transitions(json["always"])
        node.done = transitions(json["onDone"])
        node.entry = calls(json["entry"])
        node.exit = calls(json["exit"])
        node.children = (json["states"]?.pairs ?? []).map { build($0.1, key: $0.0, path: "\(path).\($0.0)", parent: node) }
        if let initial = json["initial"]?.string { node.initial = node.children.first { $0.key == initial } }
        return node
    }

    private func find(_ name: String, from source: Node) throws -> Node {
        var path = name.split(separator: ".").map(String.init)
        var found: Node?
        if name.hasPrefix("#") {
            // The longest id that starts the path: an id can itself contain dots.
            let whole = String(name.dropFirst())
            let known = byID.keys.filter { whole == $0 || whole.hasPrefix($0 + ".") }.max { $0.count < $1.count }
            found = known.flatMap { byID[$0] }
            path = known.map { whole.dropFirst($0.count).split(separator: ".").map(String.init) } ?? []
        } else if name.hasPrefix(".") {
            found = source
        } else {
            found = source.parent ?? source
        }
        for key in path { found = found?.children.first { $0.key == key } }
        guard let found else { throw StateMachineError(message: "State machine \(id): unknown target \"\(name)\" in \(source.id)") }
        return found
    }

    private func resolve(_ node: Node) throws {
        if node.isCompound, node.initial == nil { throw StateMachineError(message: "State machine \(id): \(node.id) has no such initial state") }
        func aim(_ list: inout [Transition]) throws {
            for index in list.indices {
                if let name = list[index].targetName { list[index].target = try find(name, from: node) }
            }
        }
        for index in node.on.indices { try aim(&node.on[index].1) }
        for index in node.after.indices { try aim(&node.after[index].1) }
        try aim(&node.always)
        try aim(&node.done)
        for child in node.children { try resolve(child) }
    }

    // MARK: the steps of XState

    private func candidates(_ node: Node, _ input: Input?) -> [Transition] {
        switch input {
        case nil: return node.always
        case .start: return []
        case .done(let state): return node.id == state ? node.done : []
        case .timer(let state, let delay): return node.id == state ? node.after.filter { $0.0 == delay }.flatMap(\.1) : []
        case .named(let type):
            // An exact name before a partial one ("a.*"), a partial one before "*".
            let hits = node.on.filter { $0.0 == type || $0.0 == "*" || ($0.0.hasSuffix(".*") && (type + ".").hasPrefix($0.0.dropLast())) }
            return hits.sorted { ($0.0 == type ? Int.max : $0.0.count) > ($1.0 == type ? Int.max : $1.0.count) }.flatMap(\.1)
        }
    }

    /// `input` nil selects the eventless ("always") transitions.
    private func select(_ input: Input?) -> [Transition] {
        var enabled: [Transition] = []
        var taken: Set<String> = []
        for leaf in configuration.filter({ $0.children.isEmpty }).sorted(by: { $0.order < $1.order }) {
            search: for node in [leaf] + leaf.ancestors() {
                for (index, transition) in candidates(node, input).enumerated() {
                    if let check = transition.check, guards[check.type]?(current, check.params) != true { continue }
                    if taken.insert("\(node.order)#\(index)").inserted { enabled.append(transition) }
                    break search
                }
            }
        }
        var kept: [Transition] = []
        for transition in enabled {
            let leaving = Set(exitSet(transition).map(\.order))
            var replaced: [Int] = []
            var preempted = false
            for (index, other) in kept.enumerated() where !leaving.isDisjoint(with: exitSet(other).map(\.order)) {
                if transition.source.isDescendant(of: other.source) { replaced.append(index) } else { preempted = true; break }
            }
            if preempted { continue }
            for index in replaced.reversed() { kept.remove(at: index) }
            kept.append(transition)
        }
        return kept
    }

    private func domain(_ transition: Transition) -> Node? {
        guard let target = transition.target else { return nil }
        if !transition.reenter, target === transition.source || target.isDescendant(of: transition.source) { return transition.source }
        if let common = target.ancestors().first(where: { transition.source.isDescendant(of: $0) }) { return common }
        return transition.reenter ? nil : root
    }

    private func exitSet(_ transition: Transition) -> [Node] {
        guard transition.target != nil else { return [] }
        let domain = domain(transition)
        return configuration.filter { node in
            guard let domain else { return true }
            return node.isDescendant(of: domain) || (transition.reenter && transition.source === domain && node === domain)
        }
    }

    private func enterDescendants(_ node: Node, _ entering: inout [Int: Node]) {
        if node.isCompound, let initial = node.initial {
            entering[initial.order] = initial
            enterDescendants(initial, &entering)
        } else if node.isParallel {
            enterRegions(node, &entering)
        }
    }

    private func enterRegions(_ node: Node, _ entering: inout [Int: Node]) {
        for child in node.children where !entering.values.contains(where: { $0 === child || $0.isDescendant(of: child) }) {
            entering[child.order] = child
            enterDescendants(child, &entering)
        }
    }

    private func entrySet(_ transitions: [Transition]) -> [Node] {
        var entering: [Int: Node] = [:]
        for transition in transitions {
            guard let target = transition.target else { continue }
            let domain = domain(transition)
            if transition.source !== target || transition.source !== domain || transition.reenter { entering[target.order] = target }
            enterDescendants(target, &entering)
            var ancestors = target.ancestors(upTo: domain)
            if let domain, domain.isParallel { ancestors.append(domain) }
            let limit = transition.source.parent == nil && transition.reenter ? nil : domain
            for ancestor in ancestors {
                if limit.map({ ancestor.isDescendant(of: $0) }) ?? true { entering[ancestor.order] = ancestor }
                if ancestor.isParallel { enterRegions(ancestor, &entering) }
            }
        }
        return entering.values.sorted { $0.order < $1.order }
    }

    private func isActive(_ node: Node) -> Bool { configuration.contains { $0 === node } }

    private func isFinished(_ node: Node) -> Bool {
        if node.isCompound { return node.children.contains { $0.type == "final" && isActive($0) } }
        if node.isParallel { return node.children.allSatisfy(isFinished) }
        return node.type == "final"
    }

    /// Marks what became final by entering `node` and returns the done events it raises.
    private func complete(_ node: Node, _ completed: inout Set<Int>) -> [Input] {
        var raised: [Input] = []
        let parent = node.parent
        var marker = parent?.isParallel == true ? parent : parent?.parent
        if let parent, parent.isCompound { raised.append(.done(parent.id)) }
        while let region = marker, region.isParallel, !completed.contains(region.order), isFinished(region) {
            completed.insert(region.order)
            raised.append(.done(region.id))
            marker = region.parent
        }
        if marker == nil { finished = true }
        return raised
    }

    private func microstep(_ transitions: [Transition], _ effects: inout [Effect], _ internalQueue: inout [Input]) {
        let leaving = Set(transitions.flatMap(exitSet).map(\.order))
        for node in configuration.filter({ leaving.contains($0.order) }).sorted(by: { $0.order > $1.order }) {
            effects += node.exit.map(Effect.run)
            effects += node.after.map { .cancel(node.id, $0.0) }
            configuration.removeAll { $0 === node }
        }
        for transition in transitions { effects += transition.calls.map(Effect.run) }
        enter(entrySet(transitions), &effects, &internalQueue)
    }

    private func enter(_ nodes: [Node], _ effects: inout [Effect], _ internalQueue: inout [Input]) {
        var completed: Set<Int> = []
        for node in nodes where !isActive(node) {
            configuration.append(node)
            effects += node.after.map { .arm(node.id, $0.0) }
            effects += node.entry.map(Effect.run)
            if node.type == "final" { internalQueue += complete(node, &completed) }
        }
    }

    private func macrostep(_ input: Input) throws -> [Effect] {
        var effects: [Effect] = []
        var internalQueue: [Input] = []
        // As in XState: "always" is looked at again only after a step that entered or left a state.
        var eventless = true
        if case .start = input {
            var entering: [Int: Node] = [root.order: root]
            enterDescendants(root, &entering)
            enter(entering.values.sorted { $0.order < $1.order }, &effects, &internalQueue)
        } else {
            if finished { return [] }
            let first = select(input)
            if first.isEmpty { return [] }
            objectWillChange.send()
            microstep(first, &effects, &internalQueue)
            eventless = first.contains { $0.target != nil }
        }
        var steps = 0
        while !finished {
            var next = eventless ? select(nil) : []
            if next.isEmpty {
                if internalQueue.isEmpty { break }
                next = select(internalQueue.removeFirst())
                if next.isEmpty { eventless = false; continue }
            }
            // A definition whose "always" transitions form a circle would hang the app.
            steps += 1
            if steps > 1000 { throw StateMachineError(message: "State machine \(id): the transitions never settle") }
            microstep(next, &effects, &internalQueue)
            eventless = next.contains { $0.target != nil }
        }
        return effects
    }

    // MARK: running

    // Every effect runs and the state is saved before an error of an action is thrown: a failing action must not lose a timer.
    private func apply(_ effects: [Effect], _ errors: inout [Error]) {
        for effect in effects {
            switch effect {
            case .arm(let state, let delay): arm(StateMachineSave.Timer(state: state, delay: delay, dueAt: clock.now + delay))
            case .cancel(let state, let delay): disarm(state, delay)
            case .run(let call):
                do { try actions[call.type]?(current, call.params) } catch { errors.append(error) }
            }
        }
        onChange(save())
    }

    private func send(_ event: Event, _ input: Input) throws {
        if stopped { return }
        queue.append((event, input))
        if !busy { try drain([]) }
    }

    // One event at a time: an event sent by an action waits until the step it came from is complete.
    private func drain(_ earlier: [Error]) throws {
        var errors = earlier
        busy = true
        defer { busy = false; queue = [] }
        while !queue.isEmpty, !stopped {
            let (event, input) = queue.removeFirst()
            current = event
            apply(try macrostep(input), &errors)
        }
        if let first = errors.first { throw first }
    }

    private func start() throws {
        var errors: [Error] = []
        configuration = []
        finished = false
        current = ["type": "start"]
        busy = true
        do { apply(try macrostep(.start), &errors) } catch { busy = false; throw error }
        try drain(errors)
    }

    private func arm(_ timer: StateMachineSave.Timer) {
        disarm(timer.state, timer.delay)
        tokens += 1
        let token = tokens
        let cancel = clock.setTimer(milliseconds: max(0, timer.dueAt - clock.now)) { [weak self] in self?.elapsed(token) }
        timers.append(Armed(timer: timer, token: token, cancel: cancel))
    }

    private func disarm(_ state: String, _ delay: Int64) {
        guard let index = timers.firstIndex(where: { $0.timer.state == state && $0.timer.delay == delay }) else { return }
        timers.remove(at: index).cancel()
    }

    private func elapsed(_ token: Int) {
        // Cancelled while the callback was on its way.
        guard let index = timers.firstIndex(where: { $0.token == token }) else { return }
        let timer = timers.remove(at: index).timer
        // Nobody waits for this call, so an error of an action has no caller to reach: it is logged.
        do { try send(["type": "after", "state": timer.state, "delay": timer.delay], .timer(timer.state, timer.delay)) }
        catch { NSLog("State machine %@: %@", id, error.localizedDescription) }
    }

    // MARK: saved state

    private func valueOf(_ node: Node) -> StateValue {
        let active = node.children.filter(isActive)
        if node.isParallel { return .regions(Dictionary(uniqueKeysWithValues: active.map { ($0.key, valueOf($0)) })) }
        guard let child = active.first else { return .regions([:]) }
        return child.children.isEmpty ? .leaf(child.key) : .regions([child.key: valueOf(child)])
    }

    private func nodes(_ node: Node, _ value: StateValue?) throws -> [Node] {
        let misfit = StateMachineError(message: "the saved value is not a state of \(node.id)")
        var named: [String: StateValue] = [:]
        var leaf: String?
        switch value {
        case .leaf(let key): leaf = key
        case .regions(let regions): named = regions
        case nil: break
        }
        let keys = Set(named.keys).union(leaf.map { [$0] } ?? [])
        if !keys.isSubset(of: node.children.map(\.key)) { throw misfit }
        var found = [node]
        if node.isParallel {
            for child in node.children { found += try nodes(child, named[child.key]) }
        } else if node.isCompound {
            guard keys.count <= 1, let child = node.children.first(where: { keys.contains($0.key) }) ?? node.initial else { throw misfit }
            found += try nodes(child, named[child.key])
        }
        return found
    }

    private func restore(_ data: Data, _ migrate: ((StateMachineSave) -> StateMachineSave)?) throws {
        let saved = try JSONDecoder().decode(StateMachineSave.self, from: data)
        if saved.id != id { throw StateMachineError(message: "saved for machine \"\(saved.id)\"") }
        let migrated = saved.version != version
        if migrated, migrate == nil { throw StateMachineError(message: "saved by version \"\(saved.version)\", and there is no migrate") }
        let use = migrated ? migrate!(saved) : saved
        let restored = try nodes(root, use.value)
        let known = restored.flatMap { node in node.after.map { (state: node.id, delay: $0.0) } }
        if use.timers.contains(where: { timer in !known.contains { $0.state == timer.state && $0.delay == timer.delay } }) {
            throw StateMachineError(message: "a saved timer does not exist in its state")
        }
        // A new version may have given the state a timer the old one did not have; without it the state could last for ever.
        let added = migrated ? known.filter { one in !use.timers.contains { $0.state == one.state && $0.delay == one.delay } }
            .map { StateMachineSave.Timer(state: $0.state, delay: $0.delay, dueAt: clock.now + $0.delay) } : []
        configuration = restored.sorted { $0.order < $1.order }
        finished = isFinished(root)
        for timer in (use.timers + added).sorted(by: { $0.dueAt < $1.dueAt }) { arm(timer) }
    }
}
