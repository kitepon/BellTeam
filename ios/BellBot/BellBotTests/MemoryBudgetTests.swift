import Foundation
import XCTest
@testable import BellBot

/// メモリ制御の公開契約（memory-budget.md）の読取・保存本文・操作の確定判定。
final class MemoryBudgetTests: XCTestCase {
    func testRecordAndUpdateBody() throws {
        let record = try JSONDecoder().decode(MemoryBudgetResponse.self, from: Data(#"""
        {"memoryBudget":{"revision":null,"settings":{"limitGb":null,"softPercent":55,"holdPercent":70,"idleMinutes":10}}}
        """#.utf8)).memoryBudget
        XCTAssertNil(record.revision)
        let body = MemoryBudgetUpdate(expectedRevision: record.revision, values: record.settings)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["expectedRevision", "limitGb", "softPercent", "holdPercent", "idleMinutes"])
        XCTAssertTrue(object["expectedRevision"] is NSNull)
        XCTAssertTrue(object["limitGb"] is NSNull, "上限なしはnullを明示する")
    }

    func testSoftMustBeBelowHold() {
        XCTAssertNil(MemoryBudgetValues(limitGb: 16, softPercent: 55, holdPercent: 70, idleMinutes: 10).problem)
        XCTAssertNotNil(MemoryBudgetValues(limitGb: 16, softPercent: 70, holdPercent: 70, idleMinutes: 10).problem)
    }

    func testApplyBodyConfirmsRestartAndKeepsNullLimit() throws {
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(ContainerMemoryApply(limitGb: nil))) as? [String: Any])
        XCTAssertTrue(object["limitGb"] is NSNull)
        XCTAssertEqual(object["confirmContainerRestart"] as? Bool, true)
    }

    func testContainerInfoAndOperationSettling() throws {
        let info = try JSONDecoder().decode(ContainerMemoryInfoResponse.self, from: Data(#"""
        {"container":{"supported":true,"reason":null,"hostTotalBytes":68719476736,"containerLimitBytes":21474836480,
         "configuredMemLimit":"20g","minGb":4,"maxGb":60,"operation":null}}
        """#.utf8)).container
        XCTAssertEqual(info.currentLimitGb, 20)
        let decode = { (json: String) in try JSONDecoder().decode(ContainerMemoryOperation.self, from: Data(json.utf8)) }
        let running = try decode(#"{"requestId":"r","phase":"applying","execution":"pending","verification":"pending","rollback":"not_needed","error":null,"limitGb":24}"#)
        XCTAssertFalse(running.isSettled)
        let unknown = try decode(#"{"requestId":"r","phase":"later","execution":"pending","verification":"pending","rollback":null,"error":null,"limitGb":null}"#)
        XCTAssertFalse(unknown.isSettled, "未知のphaseは確定ではない")
        let done = try decode(#"{"requestId":"r","phase":"completed","execution":"succeeded","verification":"succeeded","rollback":"not_needed","error":null,"limitGb":24}"#)
        XCTAssertTrue(done.succeeded)
        let failed = try decode(#"{"requestId":"r","phase":"failed","execution":"failed","verification":"failed","rollback":"succeeded","error":{"code":"X","message":"起動に失敗"},"limitGb":24}"#)
        XCTAssertTrue(failed.isSettled)
        XCTAssertEqual(failed.error?.text, "起動に失敗")
        XCTAssertEqual(try decode(#"{"requestId":"r","phase":"failed","execution":"failed","verification":"failed","rollback":null,"error":"CODE","limitGb":null}"#).error?.text, "CODE")
    }
}
