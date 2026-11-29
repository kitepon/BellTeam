import Foundation

struct SeatCapabilities: Decodable {
    let schema: String
    let seat: Seat
    let capabilities: [String: Capability]

    struct Seat: Decodable {
        let state: State?
        let temporaryAvailability: Availability
    }

    struct Capability: Decodable {
        let status: Status
    }

    enum State: String, UnknownDecodable {
        case idle, busy, blocked, hibernated, dead, missing, unknown

        static let unknownCase = Self.unknown
    }

    enum Availability: String, UnknownDecodable {
        case available
        case temporarilyUnavailable = "temporarily_unavailable"
        case unknown

        static let unknownCase = Self.unknown
    }

    enum Status: String, UnknownDecodable {
        case supported, unsupported, unavailable

        static let unknownCase = Self.unavailable
    }

    enum Operation: String, CaseIterable {
        case streamRead = "stream_read"
        case streamAnswer = "stream_answer"
        case approval = "approval_inspect_respond"
        case modeSelection = "mode_selection"
        case inspection, compact, review
        case mcpControls = "mcp_controls"
        case revert
    }

    func status(for operation: Operation) -> Status {
        capabilities[operation.rawValue]?.status ?? .unavailable
    }
}
