import Foundation
import XCTest
@testable import BellBot

/// Decodes the server's real output pinned by test/fixtures/job-titles/ (BellTeam #3904; the server test regenerates and compares them).
final class JobTitlesTests: XCTestCase {
    private func data(_ name: String, _ ext: String = "json") throws -> Data {
        try Data(contentsOf: XCTUnwrap(Bundle(for: JobTitlesTests.self).url(forResource: name, withExtension: ext)))
    }

    func testTitlesAndTheirVersionDecode() throws {
        let list = try JSONDecoder().decode(JobTitlesResponse.self, from: data("get-job-titles"))
        XCTAssertEqual(list.version, 1)
        XCTAssertFalse(list.titles.isEmpty)
        let after = try JSONDecoder().decode(JobTitlesResponse.self, from: data("get-job-titles-after-approval"))
        XCTAssertEqual(after.version, 2)
        XCTAssertEqual(after.titles.map(\.id), ["general", "t-new-1"])
    }

    func testDefaultTitleIsFoundByIdWhateverItsName() {
        let titles = [JobTitle(id: "t-1", name: "一般", rules: ""), JobTitle(id: "general", name: "Member", rules: "")]
        XCTAssertEqual(titles.generalId, "general")
        XCTAssertEqual([titles[0]].generalId, "")
        XCTAssertTrue(titles.needsAssignment("", current: nil), "choosing None for a new member is sent")
        XCTAssertFalse(titles.needsAssignment("general", current: nil))
    }

    func testRequestsKeepTheServerDiffAndNullableAffectedBots() throws {
        let requests = try JSONDecoder().decode(JobTitleRequestsResponse.self, from: data("get-job-title-requests")).requests
        let first = try XCTUnwrap(requests.first)
        XCTAssertEqual(first.diff.map(\.op), ["delete", "update", "create"])
        XCTAssertNil(first.diff[2].id, "a title that does not exist yet has a null id")
        XCTAssertTrue(first.diff.allSatisfy { !$0.lines.isEmpty })
        XCTAssertEqual(first.affectedBots.count, 2)
        XCTAssertEqual(first.affectedBots[0].from, JobTitleRef(id: "coordinator", name: "統括"))
        XCTAssertNil(first.affectedBots[0].to)
        XCTAssertNil(first.affectedBots[1].from)
        XCTAssertEqual(first.affectedBots[1].to?.name, "一般")
        XCTAssertTrue(first.isPending)
    }

    func testBulkResultsReadAnApprovedAndAStaleId() throws {
        let results = try JSONDecoder().decode(JobTitleDecisionsResponse.self, from: data("post-decision-results")).results
        XCTAssertEqual(results.map(\.id), ["request-1", "request-2"])
        XCTAssertNil(results[0].error)
        XCTAssertEqual(results[1].error, .init(code: "JOB_TITLES_STALE", status: 409))
        XCTAssertEqual(JobTitleDecisionResult.failureText(results), "request-2: JOB_TITLES_STALE")
        XCTAssertNil(JobTitleDecisionResult.failureText([results[0]]))
    }

    func testTheJobTitlesTopicEventIsTargetedWithoutBots() throws {
        let line = try XCTUnwrap(String(decoding: data("events-job-titles", "txt"), as: UTF8.self).split(separator: "\n").first { $0.hasPrefix("data: ") })
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(line.dropFirst(6).utf8)) as? [String: Any])
        let event = BellEvent(payload: payload, eventName: "messages")
        guard case .targeted(let topics, _, _) = event.scope else { return XCTFail("job-titles must stay a targeted event") }
        XCTAssertEqual(topics, [.jobTitles])
    }
}
