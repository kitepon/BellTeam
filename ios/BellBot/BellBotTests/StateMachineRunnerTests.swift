import XCTest
@testable import BellBot

// The same cases as test/diagrams-runner.test.mjs; the traces are the one file all languages share.
@MainActor
final class StateMachineRunnerTests: XCTestCase {
    // A clock the test moves by hand; timers that are due fire in order of time, then of setting.
    private final class FakeClock: StateMachineClock {
        private var waiting: [(number: Int, at: Int64, run: @MainActor () -> Void)] = []
        private var count = 0
        private(set) var now: Int64 = 0
        func setTimer(milliseconds: Int64, _ run: @escaping @MainActor () -> Void) -> () -> Void {
            count += 1
            let number = count
            waiting.append((number, now + milliseconds, run))
            return { [weak self] in MainActor.assumeIsolated { self?.waiting.removeAll { $0.number == number } } }
        }
        func jump(_ milliseconds: Int64) { waiting = []; now += milliseconds } // the process was down
        func advance(_ milliseconds: Int64) {
            let end = now + milliseconds
            while let due = waiting.filter({ $0.at <= end }).min(by: { ($0.at, $0.number) < ($1.at, $1.number) }) {
                waiting.removeAll { $0.number == due.number }
                now = max(now, due.at)
                due.run()
            }
            now = end
        }
    }

    private struct Boom: Error {}

    private func traces() throws -> [OrderedJSON] {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "traces", withExtension: "json"))
        return try OrderedJSON.parse(Data(contentsOf: url)).list
    }

    /// The definition as written: re-encoding it through Foundation would lose the order of the states.
    private func encode(_ json: OrderedJSON) throws -> String {
        switch json {
        case .object(let pairs): return "{" + (try pairs.map { "\(try encode(.scalar($0.0))):\(try encode($0.1))" }.joined(separator: ",")) + "}"
        case .array(let items): return "[" + (try items.map(encode).joined(separator: ",")) + "]"
        case .scalar(let value): return String(decoding: try JSONSerialization.data(withJSONObject: value, options: .fragmentsAllowed), as: UTF8.self)
        }
    }

    func testAnswerFormOfOneDecision() {
        var input = ApprovalsModel.AnswerInput()
        XCTAssertNil(input.choice)
        input.choose(.option("a")); XCTAssertEqual(input.choice, .option("a"))
        input.choose(.option("b")); XCTAssertEqual(input.choice, .option("b"))
        input.comment = "c"; input.amended(); XCTAssertNil(input.choice); XCTAssertEqual(input.comment, "c")
        input.choose(.text); input.optionGone(); XCTAssertEqual(input.choice, .text)
        input.draft = "d"; input.stop(); XCTAssertNil(input.choice); XCTAssertEqual([input.draft, input.comment], ["", ""])
    }

    func testEventsOfTheSendAndSaveMachines() {
        func walk(_ file: String, _ events: [(String, String)], ignored: String) {
            let machine = StateMachineRunner(file)
            for (event, state) in events { XCTAssertTrue(machine.take(event), "\(file) \(event)"); XCTAssertTrue(machine.isIn(state), "\(file) \(event)") }
            XCTAssertFalse(machine.take(ignored), "\(file) \(ignored)")
        }
        walk("approval-send.machine.json", [("PRESSED", "sending"), ("ACCEPTED", "awaiting-record"), ("FINISHED", "idle"), ("PRESSED", "sending"), ("FINISHED", "idle")], ignored: "ACCEPTED")
        walk("composer-send.machine.json", [("SEND", "waiting"), ("FAILED", "free"), ("SEND", "waiting"), ("ACCEPTED", "free")], ignored: "ACCEPTED")
        walk("retention-write.machine.json", [("WRITE", "writing"), ("FINISHED", "idle")], ignored: "FINISHED")
        walk("ai-language-save.machine.json", [("CHOSEN", "saving"), ("ANSWERED", "showing")], ignored: "ANSWERED")
    }

    func testEveryMachineFileOfTheAppLoads() throws {
        let files = try XCTUnwrap(Bundle(for: StateMachineRunner.self).urls(forResourcesWithExtension: "json", subdirectory: nil))
        for file in files where file.lastPathComponent.hasSuffix(".machine.json") {
            XCTAssertNoThrow(try StateMachineRunner(definition: Data(contentsOf: file)), file.lastPathComponent)
        }
    }

    func testTakeSaysWhetherTheStateHadTheEventAndPublishesOnlyThen() throws {
        let definition = #"{"id":"t","version":"1","type":"parallel","states":{"job":{"initial":"idle","states":{"idle":{"on":{"GO":{"target":"busy"}}},"busy":{"on":{"DONE":{"target":"idle"}}}}},"note":{"initial":"none","states":{"none":{}}}}}"#
        let runner = try StateMachineRunner(definition: Data(definition.utf8))
        var published = 0
        let watch = runner.objectWillChange.sink { published += 1 }
        defer { watch.cancel() }
        XCTAssertFalse(runner.take("DONE"))
        XCTAssertTrue(runner.isIn("job.idle"))
        XCTAssertEqual(published, 0)
        XCTAssertTrue(runner.take("GO"))
        XCTAssertTrue(runner.isIn("job.busy"))
        XCTAssertFalse(runner.isIn("job.idle"))
        XCTAssertFalse(runner.take("GO"), "a second press")
        XCTAssertEqual(published, 1)
    }

    func testTraces() throws {
        var runs = 0
        for trace in try traces() {
            for key in ["steps", "steps2"] {
                guard let steps = trace[key]?.list else { continue }
                runs += 1
                try run(trace, steps, "\(trace["name"]?.string ?? "?") \(key)")
            }
        }
        XCTAssertGreaterThanOrEqual(runs, 7)
        print("StateMachine traces: \(runs) runs")
    }

    private func run(_ trace: OrderedJSON, _ steps: [OrderedJSON], _ name: String) throws {
        let clock = FakeClock()
        var log: [String] = []
        let def = try XCTUnwrap(trace["def"])
        let definition = Data(try encode(def).utf8)
        let guards: [String: StateMachineRunner.Guard] = [
            "is": { event, params in event["by"] as? String == (params as? [String: Any])?["by"] as? String },
            "good": { event, _ in event["good"] as? Bool == true },
        ]
        var actions: [String: StateMachineRunner.Action] = [:]
        for action in StateMachineDefinition.inspect(def).actions {
            actions[action] = { event, params in
                let n = (params as? [String: Any])?["n"].map { ":\($0)" } ?? ""
                log.append("\(action):\(event["by"] as? String ?? "undefined")\(n)")
            }
        }
        func create(_ saved: Data?) throws -> StateMachineRunner {
            try StateMachineRunner(definition: definition, guards: guards, actions: actions, clock: clock, saved: saved,
                                   onSaveRejected: { _, reason in XCTFail("\(name): \(reason)") })
        }
        var runner = try create(nil)
        for (index, step) in steps.enumerated() {
            if let message = step["send"]?.any as? [String: Any] { try runner.send(message) }
            if let advance = step["advance"]?.any as? NSNumber { clock.advance(advance.int64Value) }
            if let restart = step["restart"]?.any as? NSNumber {
                let saved = try JSONEncoder().encode(runner.save())
                runner.stop()
                clock.jump(restart.int64Value)
                runner = try create(saved)
            }
            let value = try JSONDecoder().decode(StateValue.self, from: Data(try encode(XCTUnwrap(step["value"])).utf8))
            XCTAssertEqual(runner.value, value, "\(name) step \(index) value")
            if let expected = step["actions"]?.list { XCTAssertEqual(log, expected.compactMap(\.string), "\(name) step \(index) actions") }
            if let timers = step["timers"]?.any as? NSNumber { XCTAssertEqual(runner.save().timers.count, timers.intValue, "\(name) step \(index) timers") }
            log = []
        }
    }

    private func job(_ version: String = "1", delay: Int64 = 100) -> Data {
        Data("""
        { "id": "job", "version": "\(version)", "initial": "idle", "states": {
          "idle": { "on": { "START": { "target": "running" } } },
          "running": { "entry": [{ "type": "launch" }], "after": { "\(delay)": { "target": "failed" } }, "on": { "DONE": { "target": "idle" } } },
          "failed": { "type": "final" } } }
        """.utf8)
    }
    private let launch: [String: StateMachineRunner.Action] = ["launch": { _, _ in }]

    func testADefinitionOutsideTheSubsetOrANameWithoutAFunctionIsRefusedAtStart() {
        XCTAssertThrowsError(try StateMachineRunner(definition: job())) { XCTAssertTrue($0.localizedDescription.contains("action \"launch\" has no function")) }
        let wrong = Data("""
        { "id": "job", "initial": "idle", "states": { "idle": { "invoke": {} }, "failed": { "entry": [{ "type": "xstate.raise" }] } } }
        """.utf8)
        XCTAssertThrowsError(try StateMachineRunner(definition: wrong)) {
            let message = $0.localizedDescription
            XCTAssertTrue(message.contains("\"invoke\" is not allowed"), message)
            XCTAssertTrue(message.contains("built-in \"xstate.raise\""), message)
            XCTAssertTrue(message.contains("\"version\" is missing"), message)
        }
    }

    func testASaveThatDoesNotFitStartsAtTheInitialStateAndIsHandedBack() throws {
        let clock = FakeClock()
        let first = try StateMachineRunner(definition: job(), actions: launch, clock: clock)
        try first.send("START")
        let good = first.save()
        XCTAssertEqual(good, StateMachineSave(id: "job", version: "1", value: .leaf("running"), timers: [.init(state: "job.running", delay: 100, dueAt: 100)]))
        var other = good, old = good, gone = good, wrongTimer = good
        other.id = "other"; old.version = "0"; gone.value = .leaf("gone")
        wrongTimer.timers = [.init(state: "job.running", delay: 7, dueAt: 1)]
        for saved in try [other, old, gone, wrongTimer].map({ try JSONEncoder().encode($0) }) + [Data("\"garbage\"".utf8)] {
            var rejected: [Data] = []
            let runner = try StateMachineRunner(definition: job(), actions: launch, clock: clock, saved: saved,
                                                onSaveRejected: { data, _ in rejected.append(data) })
            XCTAssertEqual(runner.value, .leaf("idle"))
            XCTAssertEqual(rejected, [saved])
        }
    }

    func testMigrateCarriesAnOldSaveOverAndArmsATimerThatIsNewInThisVersion() throws {
        let clock = FakeClock()
        let saved = Data(#"{"id":"job","version":"1","value":"running","timers":[]}"#.utf8)
        let runner = try StateMachineRunner(definition: job("2", delay: 50), actions: launch, clock: clock, saved: saved,
                                            migrate: { $0 }, onSaveRejected: { _, reason in XCTFail(reason) })
        XCTAssertEqual(runner.value, .leaf("running"))
        clock.advance(50)
        XCTAssertEqual(runner.value, .leaf("failed"))
    }

    func testEventsSentByActionsKeepTheirOrderAndAFailingActionLosesNeitherStateNorTimer() throws {
        let clock = FakeClock()
        var saves: [StateValue] = []
        var runner: StateMachineRunner?
        let definition = Data("""
        { "id": "m", "version": "1", "initial": "a", "states": {
          "a": { "on": { "GO": { "target": "b", "actions": [{ "type": "twice" }] } } },
          "b": { "on": { "ONE": { "target": "c" } } },
          "c": { "on": { "TWO": { "target": "d" } } },
          "d": { "entry": [{ "type": "fail" }], "after": { "10": { "target": "a" } } } } }
        """.utf8)
        runner = try StateMachineRunner(definition: definition, actions: [
            "twice": { _, _ in
                try MainActor.assumeIsolated { try runner?.send("ONE"); try runner?.send("TWO") }
            },
            "fail": { _, _ in throw Boom() },
        ], clock: clock, onChange: { saves.append($0.value) })
        XCTAssertThrowsError(try runner?.send("GO")) { XCTAssertTrue($0 is Boom) }
        XCTAssertEqual(runner?.value, .leaf("d"))
        XCTAssertEqual(saves, ["a", "b", "c", "d"].map(StateValue.leaf))
        clock.advance(10)
        XCTAssertEqual(runner?.value, .leaf("a"))
    }
}
