import XCTest
@testable import BellTeam

final class MemoryBudgetSettingsTests: XCTestCase {
    private func decode(_ json: String) throws -> FeatureSettingsResponse {
        try JSONDecoder().decode(FeatureSettingsResponse.self, from: Data(json.utf8))
    }

    func testDecodesFeatureSettingsWithAndWithoutMemoryBudget() throws {
        XCTAssertNil(try decode(#"{"settings":[]}"#).memoryBudget)

        let decoded = try decode(#"""
        {
          "settings": [],
          "memoryBudget": {
            "revision": "11111111-1111-4111-8111-111111111111",
            "settings": { "limitGb": 48, "softPercent": 60, "holdPercent": 80, "idleMinutes": 15 }
          }
        }
        """#)
        XCTAssertEqual(decoded.memoryBudget, MemoryBudgetRecord(
            revision: "11111111-1111-4111-8111-111111111111",
            settings: MemoryBudgetValues(limitGb: 48, softPercent: 60, holdPercent: 80, idleMinutes: 15)
        ))
    }

    func testEncodesExplicitNullsForInitialMemoryBudgetUpdate() throws {
        let update = MemoryBudgetUpdate(expectedRevision: nil, settings: .defaults)
        let data = try JSONEncoder().encode(update)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertTrue(object["expectedRevision"] is NSNull)
        XCTAssertTrue(object["limitGb"] is NSNull)
        XCTAssertEqual(object["softPercent"] as? Int, 55)
        XCTAssertEqual(object["holdPercent"] as? Int, 70)
        XCTAssertEqual(object["idleMinutes"] as? Int, 10)
    }

    func testDecodesContainerMemoryInfoResponse() throws {
        let json = #"""
        {
          "container": {
            "supported": true,
            "reason": null,
            "hostTotalBytes": 68719476736,
            "containerLimitBytes": 21474836480,
            "configuredMemLimit": "20g",
            "minGb": 4,
            "maxGb": 60,
            "operation": null
          }
        }
        """#
        let response = try JSONDecoder().decode(ContainerMemoryInfoResponse.self, from: Data(json.utf8))
        XCTAssertTrue(response.container.supported)
        XCTAssertEqual(response.container.minGb, 4)
        XCTAssertEqual(response.container.maxGb, 60)
        XCTAssertEqual(response.container.configuredMemLimit, "20g")
    }
}
