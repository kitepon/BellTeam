import XCTest
@testable import BellBot

final class SeatCapabilitiesTests: XCTestCase {
    func testSeatLivenessAndOperationSupportDecodeIndependently() throws {
        let source = """
        {
          "schema": "bellteam.seat-capabilities.v1",
          "session_id": "fixture-session",
          "launch_id": "fixture-launch",
          "harness": "codex-machine",
          "seat": {"state": "hibernated", "temporary_availability": "temporarily_unavailable"},
          "capabilities": {
            "stream_read": {"status": "supported"},
            "approval_inspect_respond": {"status": "unsupported"},
            "stream_answer": {"status": "unavailable"},
            "inspection": {"status": "future_value"},
            "future_operation": {"status": "supported"}
          }
        }
        """
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let snapshot = try decoder.decode(SeatCapabilities.self, from: Data(source.utf8))

        XCTAssertEqual(snapshot.schema, "bellteam.seat-capabilities.v1")
        XCTAssertEqual(snapshot.seat.state, .hibernated)
        XCTAssertEqual(snapshot.seat.temporaryAvailability, .temporarilyUnavailable)
        XCTAssertEqual(snapshot.status(for: .streamRead), .supported)
        XCTAssertEqual(snapshot.status(for: .approval), .unsupported)
        XCTAssertEqual(snapshot.status(for: .streamAnswer), .unavailable)
        XCTAssertEqual(snapshot.status(for: .inspection), .unavailable)
        XCTAssertEqual(snapshot.status(for: .revert), .unavailable)
    }
}
