import Foundation

/// 常駐AIのメモリ制御の設定値（`GET`/`PATCH /api/settings/memoryBudget`、docs/architecture/modules/execution/memory-budget.md）。
struct MemoryBudgetValues: Codable, Equatable {
    var limitGb: Double?
    var softPercent: Int
    var holdPercent: Int
    var idleMinutes: Int

    static let limitGbRange = 1.0...1024.0
    static let softRange = 10...95
    static let holdRange = 15...99
    static let idleRange = 1...1440

    /// 早期休止の割合は、催促保留の割合より小さくする（サーバーの検証と同じ）。
    var problem: String? {
        softPercent < holdPercent ? nil : String(localized: "早期休止の割合は、催促保留の割合より小さくしてください。")
    }
}

struct MemoryBudgetRecord: Decodable, Equatable {
    static let path = "/api/settings/memoryBudget"
    let revision: String?
    let settings: MemoryBudgetValues
}

struct MemoryBudgetResponse: Decodable { let memoryBudget: MemoryBudgetRecord }

struct MemoryBudgetUpdate: Encodable {
    let expectedRevision: String?
    let values: MemoryBudgetValues

    // 初回のexpectedRevisionと上限なしのlimitGbはnullを明示する（キーの省略は入力不正）。
    func encode(to encoder: Encoder) throws {
        enum Key: String, CodingKey { case expectedRevision, limitGb, softPercent, holdPercent, idleMinutes }
        var body = encoder.container(keyedBy: Key.self)
        try body.encode(expectedRevision, forKey: .expectedRevision)
        try body.encode(values.limitGb, forKey: .limitGb)
        try body.encode(values.softPercent, forKey: .softPercent)
        try body.encode(values.holdPercent, forKey: .holdPercent)
        try body.encode(values.idleMinutes, forKey: .idleMinutes)
    }
}

/// コンテナの実メモリ上限（`GET /api/settings/memoryBudget/container`）。
struct ContainerMemoryInfo: Decodable, Equatable {
    static let path = MemoryBudgetRecord.path + "/container"
    let supported: Bool
    let reason: String?
    let containerLimitBytes: Double?
    let minGb: Double
    let maxGb: Double?
    let operation: ContainerMemoryOperation?

    var currentLimitGb: Double? { containerLimitBytes.map { $0 / 1_073_741_824 } }
}

struct ContainerMemoryInfoResponse: Decodable { let container: ContainerMemoryInfo }

/// 反映の進み具合。phaseと結果の値は更新の操作（UpdateOperation）と同じ語彙。
struct ContainerMemoryOperation: Decodable, Equatable {
    let requestId: String
    let phase: UpdateOperation.Phase
    let execution: UpdateOperation.Outcome
    let verification: UpdateOperation.Outcome
    let rollback: String?
    let error: ContainerMemoryFailure?
    let limitGb: Double?

    /// 結果が確定し、照会を続ける必要がない状態。unknownは確定ではない。
    var isSettled: Bool { phase == .completed || phase == .failed }
    var succeeded: Bool { phase == .completed && execution == .succeeded && verification == .succeeded }
}

/// `error`は文字列でもオブジェクトでも来うる。読めた文だけを出す。
struct ContainerMemoryFailure: Decodable, Equatable {
    let text: String

    init(from decoder: Decoder) throws {
        let one = try decoder.singleValueContainer()
        if let text = try? one.decode(String.self) { self.text = text; return }
        struct Object: Decodable { let message: String?; let code: String? }
        let object = try one.decode(Object.self)
        text = object.message ?? object.code ?? ""
    }
}

struct ContainerMemoryOperationResponse: Decodable { let operation: ContainerMemoryOperation }

struct ContainerMemoryApply: Encodable {
    let limitGb: Double?
    let confirmContainerRestart = true

    func encode(to encoder: Encoder) throws {
        enum Key: String, CodingKey { case limitGb, confirmContainerRestart }
        var body = encoder.container(keyedBy: Key.self)
        try body.encode(limitGb, forKey: .limitGb)
        try body.encode(confirmContainerRestart, forKey: .confirmContainerRestart)
    }
}
