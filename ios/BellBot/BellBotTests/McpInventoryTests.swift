import Foundation
import XCTest
@testable import BellBot

/// MCP: the GET body (sections, badges, key names only, sync), the add form's body, and the write answers (2xx / rejections keep their words; other statuses are errors).
final class McpInventoryTests: XCTestCase {
    private let body = #"""
    {"schema":"bellteam.mcp-inventory.v1","items":[
     {"id":"bellteam","name":"BellTeam","origin":"commercial","editable":false,"managedBy":"builtin","transport":"http","status":"active","summary":"core"},
     {"id":"call-bridge","name":"Call Bridge","origin":"commercial","editable":false,"managedBy":"feature_setting","transport":"http","status":"active"},
     {"id":"mine","name":"Mine","origin":"personal","editable":true,"managedBy":"personal_registry","transport":"stdio","status":"active","envKeys":["TOKEN"]},
     {"id":"hosted","name":"Hosted","origin":"personal","editable":false,"managedBy":"host_file","transport":"stdio"},
     {"id":"cli","name":"Cli","origin":"personal","editable":false,"managedBy":"cli_config","headerKeys":["Authorization"]}],
     "sync":{"state":"apply_failed","lastAppliedAt":null,"error":"codex write failed"}}
    """#

    func testSplitsSectionsAndBadges() throws {
        let inventory = try JSONDecoder().decode(McpInventory.self, from: Data(body.utf8))
        XCTAssertEqual(inventory.commercial.map(\.id), ["bellteam", "call-bridge"])
        XCTAssertEqual(inventory.personal.map(\.id), ["mine", "hosted", "cli"])
        XCTAssertEqual(inventory.personal.map(\.editable), [true, false, false])
        XCTAssertEqual(inventory.personal.map(\.sourceLabel), [nil, "ホスト配置", "CLI直接登録"])
        XCTAssertEqual(inventory.personal[0].envKeys, ["TOKEN"], "値は来ない。キー名だけ")
        XCTAssertEqual(inventory.personal[2].headerKeys, ["Authorization"])
        XCTAssertTrue(inventory.sync.failed)
        XCTAssertEqual(inventory.sync.error, "codex write failed")
    }

    func testAddFormBuildsTheBody() throws {
        var form = McpAddForm(id: " files ", name: "Files", command: "npx", args: "-y\n  @x/server  \n\n", env: "A=1\nB = two=2\n")
        XCTAssertTrue(form.canSend)
        let stdio = try form.request()
        XCTAssertEqual(stdio, McpAddRequest(id: "files", name: "Files", transport: "stdio", command: "npx", args: ["-y", "@x/server"], env: ["A": "1", "B": "two=2"]))
        let json = try JSONSerialization.jsonObject(with: JSONEncoder().encode(stdio)) as? [String: Any]
        XCTAssertNil(json?["url"], "使わない欄は送らない")

        form = McpAddForm(id: "web", name: "Web", transport: "http", url: "https://x.example/mcp", headers: "Authorization: Bearer a:b")
        XCTAssertEqual(try form.request(), McpAddRequest(id: "web", name: "Web", transport: "http", url: "https://x.example/mcp", headers: ["Authorization": "Bearer a:b"]))
        XCTAssertFalse(McpAddForm(id: "x", name: "X", transport: "http").canSend, "URLが無い")
    }

    func testBadLinesNameTheirNumber() {
        XCTAssertThrowsError(try McpAddForm(id: "a", name: "A", command: "c", env: "A=1\nbroken").request()) { XCTAssertEqual($0 as? McpAddForm.Failure, .env(line: 2)) }
        XCTAssertThrowsError(try McpAddForm(id: "a", name: "A", transport: "http", url: "https://x", headers: "=v").request()) { XCTAssertEqual($0 as? McpAddForm.Failure, .header(line: 1)) }
    }

    func testWriteAnswers() throws {
        XCTAssertEqual(try McpWriteOutcome.read(status: 201, data: Data("{}".utf8)), .done)
        XCTAssertEqual(try McpWriteOutcome.read(status: 409, data: Data(#"{"error":"MCP_ID_RESERVED"}"#.utf8)), .rejected("このIDは商用標準のMCPが使っています。別のIDにしてください。"))
        XCTAssertEqual(try McpWriteOutcome.read(status: 409, data: Data(#"{"error":"MCP_ID_CONFLICT"}"#.utf8)), .rejected("同じIDのMCPがすでにあります。別のIDにしてください。"))
        XCTAssertEqual(try McpWriteOutcome.read(status: 403, data: Data(#"{"error":"MCP_NOT_EDITABLE"}"#.utf8)), .rejected("このMCPは変更できません。"))
        XCTAssertEqual(try McpWriteOutcome.read(status: 400, data: Data(#"{"error":"MCP_INPUT_INVALID","message":"commandが空です"}"#.utf8)), .rejected("commandが空です"))
        XCTAssertThrowsError(try McpWriteOutcome.read(status: 503, data: Data())) {
            XCTAssertEqual(($0 as? BellAPIError)?.errorDescription, BellAPIError.guidance(503))
        }
        XCTAssertThrowsError(try McpWriteOutcome.read(status: 401, data: Data())) { XCTAssertTrue(BellAPIError.isAuthenticationError($0)) }
    }
}
