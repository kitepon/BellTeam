import Foundation

// The Swift form of src/diagrams/definition.mjs: the portable subset of XState that every runner understands.
// Contract: docs/architecture/modules/diagrams/README.md, "Public contract".

/// JSON that keeps the order of object keys: the order of states decides the order of entry and exit actions,
/// and Foundation's JSON reader loses it.
indirect enum OrderedJSON {
    case object([(String, OrderedJSON)])
    case array([OrderedJSON])
    case scalar(Any)

    static func parse(_ data: Data) throws -> OrderedJSON {
        // Foundation validates the whole text first, so the reader below only has to follow its shape.
        _ = try JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed)
        let bytes = [UInt8](data)
        var index = 0
        func skip() { while index < bytes.count, [0x20, 0x09, 0x0A, 0x0D, 0x2C, 0x3A].contains(bytes[index]) { index += 1 } }
        func token() throws -> Any {
            let start = index
            if bytes[index] == UInt8(ascii: "\"") {
                index += 1
                while bytes[index] != UInt8(ascii: "\"") { index += bytes[index] == UInt8(ascii: "\\") ? 2 : 1 }
                index += 1
            } else {
                while index < bytes.count, ![0x20, 0x09, 0x0A, 0x0D, 0x2C, 0x5D, 0x7D].contains(bytes[index]) { index += 1 }
            }
            return try JSONSerialization.jsonObject(with: Data(bytes[start..<index]), options: .fragmentsAllowed)
        }
        func value() throws -> OrderedJSON {
            skip()
            switch bytes[index] {
            case UInt8(ascii: "{"):
                index += 1
                var pairs: [(String, OrderedJSON)] = []
                while true {
                    skip()
                    if bytes[index] == UInt8(ascii: "}") { index += 1; return .object(pairs) }
                    let key = try token() as? String ?? ""
                    let item = try value()
                    // As in JavaScript, a repeated key keeps its place and takes the later value.
                    if let at = pairs.firstIndex(where: { $0.0 == key }) { pairs[at].1 = item } else { pairs.append((key, item)) }
                }
            case UInt8(ascii: "["):
                index += 1
                var items: [OrderedJSON] = []
                while true {
                    skip()
                    if bytes[index] == UInt8(ascii: "]") { index += 1; return .array(items) }
                    items.append(try value())
                }
            default: return .scalar(try token())
            }
        }
        return try value()
    }

    subscript(_ key: String) -> OrderedJSON? { pairs?.first { $0.0 == key }?.1 }
    var pairs: [(String, OrderedJSON)]? { if case .object(let pairs) = self { return pairs }; return nil }
    var list: [OrderedJSON] { if case .array(let items) = self { return items }; return [self] }
    var string: String? { if case .scalar(let value) = self { return value as? String }; return nil }
    var any: Any {
        switch self {
        case .object(let pairs): return Dictionary(uniqueKeysWithValues: pairs.map { ($0.0, $0.1.any) })
        case .array(let items): return items.map(\.any)
        case .scalar(let value): return value
        }
    }
}

struct StateMachineInspection {
    var problems: [String] = []
    var guards: [String] = []
    var actions: [String] = []
}

enum StateMachineDefinition {
    private static let stateKeys: Set<String> = ["id", "initial", "states", "type", "on", "always", "after", "onDone", "entry", "exit", "tags", "description"]
    private static let transitionKeys: Set<String> = ["target", "guard", "actions", "reenter", "description"]

    static func inspect(_ definition: OrderedJSON) -> StateMachineInspection {
        // Apart, not in one value: a name is added to one list while a problem is added to another.
        var found = StateMachineInspection()
        var guards: [String] = []
        var actions: [String] = []
        func bad(_ at: String, _ text: String) { found.problems.append("\(at.isEmpty ? "(root)" : at): \(text)") }
        func label(_ at: String, _ text: String) -> String { at.isEmpty ? text : "\(at) \(text)" }
        func named(_ value: OrderedJSON, _ at: String, _ names: inout [String]) {
            guard let pairs = value.pairs, let type = value["type"]?.string else { return bad(at, "must be written as { \"type\": \"name\", \"params\": { } }") }
            for (key, _) in pairs where key != "type" && key != "params" { bad(at, "\"\(key)\" is not allowed; use type and params") }
            if type.hasPrefix("xstate.") || type.hasPrefix("@xstate.") { return bad(at, "the built-in \"\(type)\" is not allowed") }
            if !names.contains(type) { names.append(type) }
        }
        func transitions(_ value: OrderedJSON?, _ at: String) {
            for item in value?.list ?? [] {
                guard let pairs = item.pairs else { bad(at, "a transition is an object, for example { \"target\": \"idle\" }"); continue }
                for (key, _) in pairs where !transitionKeys.contains(key) { bad(at, "\"\(key)\" is not allowed in a transition") }
                if let target = item["target"], target.string == nil { bad(at, "target is one state name") }
                if let check = item["guard"] { named(check, "\(at) guard", &guards) }
                for action in item["actions"]?.list ?? [] { named(action, "\(at) actions", &actions) }
            }
        }
        func state(_ node: OrderedJSON, _ at: String) {
            guard let pairs = node.pairs else { return bad(at, "a state is an object") }
            for (key, _) in pairs where !stateKeys.contains(key) && !(key == "version" && at.isEmpty) { bad(at, "\"\(key)\" is not allowed") }
            let type = node["type"]?.string
            if node["type"] != nil, type != "parallel", type != "final" { bad(at, "type is \"parallel\" or \"final\"") }
            if node["states"] != nil, type != "parallel", node["initial"]?.string == nil { bad(at, "a state with states needs \"initial\"") }
            if node["onDone"] != nil, node["states"] == nil { bad(at, "onDone needs a state with states") }
            if let tags = node["tags"] {
                if case .array(let items) = tags, items.allSatisfy({ $0.string != nil }) {} else { bad(at, "tags is a list of names") }
            }
            for key in ["entry", "exit"] {
                for action in node[key]?.list ?? [] { named(action, label(at, key), &actions) }
            }
            for (event, value) in node["on"]?.pairs ?? [] { transitions(value, label(at, "on \(event)")) }
            for (delay, value) in node["after"]?.pairs ?? [] {
                if !delay.allSatisfy({ $0.isASCII && $0.isNumber }) || Int64(delay) == nil { bad(at, "after \"\(delay)\": the delay is a whole number of milliseconds") }
                transitions(value, label(at, "after \(delay)"))
            }
            transitions(node["always"], label(at, "always"))
            transitions(node["onDone"], label(at, "onDone"))
            for (name, child) in node["states"]?.pairs ?? [] { state(child, at.isEmpty ? name : "\(at).\(name)") }
        }
        guard definition.pairs != nil else { bad("", "the definition is a JSON object"); return found }
        for key in ["id", "version"] where definition[key]?.string?.isEmpty != false { bad("", "\"\(key)\" is missing") }
        if definition["states"]?.pairs == nil { bad("", "\"states\" is missing") }
        state(definition, "")
        found.guards = guards
        found.actions = actions
        return found
    }
}
