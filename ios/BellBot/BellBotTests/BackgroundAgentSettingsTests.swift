import Foundation
import XCTest
@testable import BellBot

/// ミカの公開契約v1（背景の要約AIの設定）の合成fixtureで、読取・保存本文・候補の判定を確かめる。
final class BackgroundAgentSettingsTests: XCTestCase {
    func testSettingsDistinguishUnsupportedServerFromUnconfiguredAndConfigured() throws {
        let decode = { (json: String) in try JSONDecoder().decode(FeatureSettingsResponse.self, from: Data(json.utf8)) }
        XCTAssertNil(try decode(#"{"settings":[]}"#).backgroundAgent, "旧版は設定不可。未設定扱いにしない")
        XCTAssertEqual(try decode(#"{"settings":[],"backgroundAgent":{"revision":null,"selection":null}}"#).backgroundAgent,
                       BackgroundAgentRecord(revision: nil, selection: nil))
        let configured = try decode(#"""
        {"settings":[],"backgroundAgent":{"revision":"11111111-1111-4111-8111-111111111111",
         "selection":{"harness":"codex","model":"gpt-6.1-sol","reasoningEffort":"high"}}}
        """#).backgroundAgent
        XCTAssertEqual(configured?.selection, BackgroundAgentSelection(harness: "codex", model: "gpt-6.1-sol", reasoningEffort: "high"))
    }

    func testUpdateSendsExactlyFourKeysWithExplicitNullRevision() throws {
        let body = BackgroundAgentUpdate(expectedRevision: nil,
                                         selection: BackgroundAgentSelection(harness: "codex", model: "gpt-6.1-sol", reasoningEffort: "high"))
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        XCTAssertEqual(Set(object.keys), ["expectedRevision", "harness", "model", "reasoningEffort"])
        XCTAssertTrue(object["expectedRevision"] is NSNull)
        XCTAssertEqual(object["reasoningEffort"] as? String, "high")
    }

    func testModelChoiceLabelUsesDisplayNameAndFallsBackToId() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase // BellAPIと同じ
        let catalog = try decoder.decode(ModelsResponse.self, from: Data(#"""
        {"models":{
          "claude":{"efforts":[],"models":[{"id":"fable","display_name":"Fable 5.2","efforts":[],"fast":false}]},
          "cursor":{"efforts":[],"models":[{"id":"auto","display_name":null,"efforts":[],"fast":false},{"id":"old","efforts":[],"fast":false}]}}}
        """#.utf8)).models
        let fable = try XCTUnwrap(catalog["claude"]?.models.first)
        XCTAssertEqual(fable.label, "Fable 5.2")
        XCTAssertEqual(fable.id, "fable", "保存値はidのまま")
        XCTAssertEqual(catalog["cursor"]?.models.map(\.label), ["auto", "old"], "nullと欠落はidを表示")
    }

    func testChoicesUseEachModelsOwnEffortsAndNeverSubstitute() throws {
        let catalog = try JSONDecoder().decode(ModelsResponse.self, from: Data(#"""
        {"models":{
          "codex":{"efforts":["low","high"],"models":[{"id":"synthetic-high-only","efforts":["high"],"fast":false},{"id":"no-effort","efforts":[],"fast":false}]},
          "grok":{"efforts":[],"models":[],"error":{"code":"MODEL_CATALOG_UNAVAILABLE","message":"モデル一覧を取得できません。"}}}}
        """#.utf8)).models
        let choices = BackgroundAgentChoices(catalog: catalog)
        let check = { (harness: String, model: String, effort: String) in
            choices.problem(for: BackgroundAgentSelection(harness: harness, model: model, reasoningEffort: effort))
        }
        XCTAssertNil(check("codex", "synthetic-high-only", "high"))
        XCTAssertNotNil(check("codex", "synthetic-high-only", "low"), "harness全体のeffortsでは許可しない")
        XCTAssertNil(check("codex", "no-effort", ""), "個別effortsが空の時だけCLIの既定")
        XCTAssertNotNil(check("codex", "no-effort", "high"))
        XCTAssertEqual(check("codex", "gone-model", "high"), "保存されているモデルは現在の候補にありません。選び直してください。")
        XCTAssertNotNil(check("codex", "", ""))
        XCTAssertEqual(check("grok", "any", ""), "モデル一覧を取得できません。")
        XCTAssertNotNil(check("claude", "any", ""), "候補を読めないharnessは保存しない")
    }

    func testRoutingSettingsDecodeAndStatusAndBanner() throws {
        let json = #"""
        {"routing":{
          "schema":"bellteam.routing-settings.v1",
          "revision":"22222222-2222-4222-8222-222222222222",
          "providers":{"typesafe":{"configured":true},"gemini":{"configured":false}},
          "priority":"typesafe",
          "features":{"roomRouting":true,"cloneOffload":false},
          "runtime":{"state":"fallback","activeProvider":"gemini","fallbackFrom":"typesafe","fallbackReason":"rate_limit","cooldownUntil":"2027-01-02T07:00:00Z","message":"TypeSafeが上限に達したため切り替え中です。"},
          "error":null
        }}
        """#
        let routing = try JSONDecoder().decode(RoutingSettingsResponse.self, from: Data(json.utf8)).routing
        XCTAssertEqual(routing.schema, RoutingSettings.schemaName)
        XCTAssertEqual(routing.status, "enabled")
        XCTAssertEqual(routing.badge.text, "有効")
        XCTAssertTrue(routing.runtime.showsFallbackNotice)
        XCTAssertNotNil(RoutingSettings.formatCooldown(routing.runtime.cooldownUntil))
        XCTAssertNil(RoutingSettings.formatCooldown(nil))
        XCTAssertNil(RoutingSettings.formatCooldown("not-a-date"))

        let normal = RoutingSettings.Runtime(state: "normal", activeProvider: "typesafe", fallbackFrom: nil, fallbackReason: nil, cooldownUntil: nil, message: nil)
        XCTAssertFalse(normal.showsFallbackNotice)
        let unavailable = RoutingSettings.Runtime(state: "unavailable", activeProvider: nil, fallbackFrom: "typesafe", fallbackReason: "quota", cooldownUntil: nil, message: "利用できません")
        XCTAssertTrue(unavailable.showsFallbackNotice)
    }

    func testRoutingSettingsUpdateEncodingOmitsUnchangedAndClearsExplicitly() throws {
        let body = RoutingSettingsUpdate(
            revision: "rev-1",
            typesafeApiKey: nil,
            geminiApiKey: "",
            priority: "gemini",
            features: .init(roomRouting: true, cloneOffload: true)
        )
        let obj = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(body)) as? [String: Any])
        XCTAssertEqual(Set(obj.keys), ["revision", "geminiApiKey", "priority", "features"])
        XCTAssertNil(obj["typesafeApiKey"])
        XCTAssertEqual(obj["geminiApiKey"] as? String, "")
        XCTAssertEqual(obj["priority"] as? String, "gemini")
        XCTAssertNil(obj["enabled"])
        XCTAssertNil(obj["values"])
    }

    func testRoutingSettingsSymmetricKeyValidationAndDraftGuard() {
        XCTAssertTrue(RoutingSettings.isValidAPIKey("AIzaSy-test_1234567890!"))
        XCTAssertFalse(RoutingSettings.isValidAPIKey(""))
        XCTAssertFalse(RoutingSettings.isValidAPIKey("has space"))
        XCTAssertFalse(RoutingSettings.isValidAPIKey("日本語キー"))
        XCTAssertFalse(RoutingSettings.isValidAPIKey(String(repeating: "a", count: 513)))

        // Symmetric C6 validation on both keys
        XCTAssertNotNil(RoutingSettings.draftProblem(
            typesafeConfigured: true, typesafeDraft: "bad key", typesafeClear: false,
            geminiConfigured: false, geminiDraft: "", geminiClear: false,
            roomRouting: true, cloneOffload: false
        ))
        XCTAssertNotNil(RoutingSettings.draftProblem(
            typesafeConfigured: true, typesafeDraft: "", typesafeClear: false,
            geminiConfigured: false, geminiDraft: "bad key", geminiClear: false,
            roomRouting: true, cloneOffload: false
        ))
        // Clearing last configured key while a toggle is on is blocked
        XCTAssertNotNil(RoutingSettings.draftProblem(
            typesafeConfigured: true, typesafeDraft: "", typesafeClear: true,
            geminiConfigured: false, geminiDraft: "", geminiClear: false,
            roomRouting: true, cloneOffload: false
        ))
        // Clearing last configured key while both toggles are off is allowed
        XCTAssertNil(RoutingSettings.draftProblem(
            typesafeConfigured: true, typesafeDraft: "", typesafeClear: true,
            geminiConfigured: false, geminiDraft: "", geminiClear: false,
            roomRouting: false, cloneOffload: false
        ))
        // Clearing TypeSafe while supplying a valid Gemini key is allowed
        XCTAssertNil(RoutingSettings.draftProblem(
            typesafeConfigured: true, typesafeDraft: "", typesafeClear: true,
            geminiConfigured: false, geminiDraft: "AIzaSy-valid", geminiClear: false,
            roomRouting: true, cloneOffload: true
        ))
    }
}
