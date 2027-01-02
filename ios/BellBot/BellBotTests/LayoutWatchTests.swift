import UIKit
import XCTest
@testable import BellBot

/// 合成の入力で、終了の後に残る数値が1回の未完・連続した多数回・多すぎるセルを見分けられることと、通常の経路が軽いことを確かめる。
final class LayoutWatchTests: XCTestCase {
    private var path = ""
    private var tick: UInt64 = 1_000_000_000

    override func setUp() {
        path = NSTemporaryDirectory() + "layout-watch-\(UUID().uuidString).bin"
        tick = 1_000_000_000
    }

    override func tearDown() {
        try? FileManager.default.removeItem(atPath: path)
        try? FileManager.default.removeItem(atPath: path + ".pending")
    }

    /// A main thread that stops answering leaves its memory and stack; one that answers leaves nothing.
    @MainActor
    func testSilentMainThreadLeavesItsStackAndMemory() throws {
        func run(blocked: Bool) throws -> String? {
            try? FileManager.default.removeItem(atPath: path)
            let watch = try XCTUnwrap(LayoutWatch(path: path, startsWatcher: false))
            let done = expectation(description: "two wakes")
            DispatchQueue.global().async {
                watch.watch()
                Thread.sleep(forTimeInterval: 2.2)
                watch.watch()
                done.fulfill()
            }
            if blocked { Thread.sleep(forTimeInterval: 2.6) }
            wait(for: [done], timeout: 5)
            return try XCTUnwrap(LayoutWatch(path: path, startsWatcher: false)).recoveredLog
        }
        let log = try XCTUnwrap(run(blocked: true))
        XCTAssertTrue(log.contains("shape=main_stall"), log)
        XCTAssertTrue(log.contains("stall_footprint_kb="), log)
        XCTAssertTrue(log.contains("stall_compressed_kb="), log)
        #if arch(arm64)
        XCTAssertTrue(log.contains("main_stack="), log)
        XCTAssertTrue(log.contains("BellBot") || log.contains("BellTeam"), "a frame of this app: \(log)")
        #endif
        try? FileManager.default.removeItem(atPath: path + ".pending")
        XCTAssertNil(try run(blocked: false))
    }

    private func launch() throws -> LayoutWatch {
        try XCTUnwrap(LayoutWatch(path: path, startsWatcher: false, now: { [unowned self] in tick }))
    }

    private func pass(_ watch: LayoutWatch, ms: UInt64, applied: Int = 20, rows: Int = 100) {
        watch.enter(rows: rows, contentHeight: 5000, offsetY: 4200, width: 393, height: 700, bottomInset: 80)
        for _ in 0..<applied { watch.applied() }
        tick += ms * 1_000_000
        watch.exit()
    }

    /// 終了＝同じファイルを新しい起動が開く。記録を閉じる処理は走らない。
    private func relaunch() throws -> String? { try launch().recoveredLog }

    /// The record as it would be read after a stall with the watch in its present state.
    @MainActor
    private func transitionFlag(_ change: (LayoutWatch, ConversationListView) -> Void) throws -> String {
        let watch = try launch()
        let host = ConversationListView(list: ConversationCollectionView(frame: .zero, collectionViewLayout: NewestFirstLayout()))
        change(watch, host)
        watch.enter(rows: 100, contentHeight: 5000, offsetY: 4200, width: 393, height: 700, bottomInset: 80)
        tick += 3_000_000_000
        watch.watch()
        let log = try XCTUnwrap(try relaunch())
        return log.components(separatedBy: "\n").first { $0.hasPrefix("in_transition=") } ?? ""
    }

    @MainActor
    func testTransitionFlagFallsWhenItsTransitionCompletesOrIsCancelled() throws {
        var done: [() -> Void] = []
        XCTAssertEqual(try transitionFlag { watch, host in host.track(watch) { done.append($0); return true } }, "in_transition=1")
        XCTAssertEqual(try transitionFlag { watch, host in
            host.track(watch) { done.append($0); return true }
            done.last?()
            done.last?()
        }, "in_transition=0")
    }

    @MainActor
    func testEndOfAnOlderTransitionKeepsANewerOne() throws {
        var done: [() -> Void] = []
        XCTAssertEqual(try transitionFlag { watch, host in
            host.track(watch) { done.append($0); return true }
            host.track(watch) { done.append($0); return true }
            done[0]()
        }, "in_transition=1")
    }

    @MainActor
    func testRefusedTransitionIsNotCounted() throws {
        XCTAssertEqual(try transitionFlag { watch, host in host.track(watch) { _ in false } }, "in_transition=0")
    }

    @MainActor
    func testLeavingTheWindowEndsTheTransition() throws {
        var done: [() -> Void] = []
        XCTAssertEqual(try transitionFlag { watch, host in
            host.track(watch) { done.append($0); return true }
            host.didMoveToWindow()
        }, "in_transition=0")
    }

    func testOneUnfinishedLayoutIsRecoveredAfterTermination() throws {
        let watch = try launch()
        pass(watch, ms: 30)
        tick += 400_000_000
        watch.enter(rows: 100, contentHeight: 5000, offsetY: 4200, width: 393, height: 700, bottomInset: 80)
        for _ in 0..<5000 { watch.applied() }
        for _ in 0..<7 { watch.measured() }
        tick += 1_200_000_000; watch.watch()
        tick += 1_900_000_000; watch.watch()
        // ここでOSが終了させる：exit()は呼ばれない。
        let log = try XCTUnwrap(try relaunch())
        XCTAssertTrue(log.contains("shape=unfinished_layout"), log)
        XCTAssertTrue(log.contains("layout_unfinished=1"))
        XCTAssertTrue(log.contains("unfinished_min_ms=3100"), log)
        XCTAssertTrue(log.contains("unfinished_applied=5000"))
        XCTAssertTrue(log.contains("unfinished_measured=7"))
        XCTAssertTrue(log.contains("last_pass_rows=100"))
        XCTAssertTrue(log.contains("burst_passes=0"), "未完の配置が新しい連なりを始める")
        XCTAssertTrue(log.contains("max_pass_ms=30"))
    }

    func testManySequentialLayoutsAreToldApartFromOneUnfinished() throws {
        let watch = try launch()
        for _ in 0..<300 { pass(watch, ms: 20); tick += 5_000_000 }
        let log = try XCTUnwrap(try relaunch())
        XCTAssertTrue(log.contains("shape=sequential_layouts"), log)
        XCTAssertTrue(log.contains("layout_unfinished=0"))
        XCTAssertTrue(log.contains("unfinished_min_ms=0"))
        XCTAssertTrue(log.contains("burst_passes=300"))
        XCTAssertTrue(log.contains("burst_ms=6000"), "20ms x 300")
        XCTAssertTrue(log.contains("max_pass_ms=20"), "1回ずつは短い")
        XCTAssertTrue(log.contains("max_applied_in_pass=20"))
    }

    /// 連なりの原因の見分け：内容高さ・境界・位置の変化、測り直しだけの周を数える。
    func testBurstCountersTellTheTriggersApart() throws {
        let w = try launch()
        func pass(content: CGFloat, offset: CGFloat, measured: Int) {
            w.enter(rows: 100, contentHeight: content, offsetY: offset, width: 393, height: 700, bottomInset: 80)
            for _ in 0..<measured { w.measured() }
            tick += 40_000_000; w.exit(); tick += 1_000_000
        }
        pass(content: 5000, offset: 4200, measured: 0)
        for i in 0..<30 {
            // 測り直しで内容高さが1ptずつ揺れ、位置も毎回動き、境界は動かない。
            pass(content: 5000 + CGFloat(i % 2 == 0 ? 1 : 0), offset: 4200 + CGFloat(i % 2 == 0 ? 1 : 0), measured: 8)
        }
        let log = try XCTUnwrap(try relaunch())
        XCTAssertTrue(log.contains("shape=sequential_layouts"), log)
        XCTAssertTrue(log.contains("burst_passes=31"), log)
        XCTAssertTrue(log.contains("burst_content_changed=31"), "最初の周（0から）と、毎周の1pt揺れ。\(log)")
        XCTAssertTrue(log.contains("burst_bounds_changed=1"), "最初の周だけ")
        XCTAssertTrue(log.contains("burst_width_changed=1"), "幅も最初の周だけ（高さだけの変化は bounds − width）")
        XCTAssertTrue(log.contains("burst_wall_ms=1270"), "31周×40ms＋隙間30×1ms。\(log)")
        XCTAssertTrue(log.contains("burst_offset_changed=31"), log)
        XCTAssertTrue(log.contains("burst_measured_passes=30"), log)
    }

    func testOversizedVisibleSetIsToldApartFromBoth() throws {
        let watch = try launch()
        pass(watch, ms: 40, applied: 5000, rows: 5000)
        let log = try XCTUnwrap(try relaunch())
        XCTAssertTrue(log.contains("shape=oversized_pass"), log)
        XCTAssertTrue(log.contains("max_applied_in_pass=5000"))
        XCTAssertTrue(log.contains("burst_passes=1"))
        XCTAssertTrue(log.contains("layout_unfinished=0"))
    }

    func testOrdinaryUseLeavesNothingToReport() throws {
        let watch = try launch()
        for _ in 0..<50 { pass(watch, ms: 8); tick += 400_000_000 }
        XCTAssertNil(try relaunch())
        XCTAssertNil(try relaunch(), "読んだ後の起動は新しい記録から始まり、前の数値を繰り返さない")
    }

    func testAKillRightAfterEnteringIsNotReportedAsAStall() throws {
        let watch = try launch()
        watch.enter(rows: 10, contentHeight: 100, offsetY: 0, width: 393, height: 700, bottomInset: 0)
        tick += 300_000_000; watch.watch()
        XCTAssertNil(try relaunch(), "1秒の目印が付く前の終了は固まりと見なさない")
    }

    func testMainStallIsReportedWhateverThePhase() throws {
        for (phase, word) in [(LayoutWatch.Phase.background, "background"), (.inactive, "inactive"), (.active, "active")] {
            let watch = try launch()
            watch.phase(phase)
            tick += 3_000_000_000; watch.watch() // the main queue never answers (blocked)
            let log = try XCTUnwrap(try relaunch(), word)
            XCTAssertTrue(log.contains("shape=main_stall"), log)
            XCTAssertTrue(log.contains("phase=\(word)"), log)
            XCTAssertTrue(log.contains("main_silent_ms=3000"), log)
            XCTAssertTrue(log.contains("layout_in_progress=0"), "the stall is outside the conversation list's layout")
            try launch().clearRecovered()
        }
    }

    func testShortSilenceOrLiveMainQueueIsNotReported() throws {
        let watch = try launch()
        watch.phase(.background)
        tick += 1_500_000_000; watch.watch()
        XCTAssertNil(try relaunch(), "one missed probe (a process suspended between a wake and its probe) is not a stall")
    }

    func testUnsentFiguresSurviveAnEarlyRelaunchUntilSent() throws {
        let watch = try launch()
        tick += 3_000_000_000; watch.watch()
        XCTAssertNotNil(try relaunch(), "first relaunch (no server URL yet) reads them")
        let second = try launch() // a second relaunch starts a new, empty record
        XCTAssertTrue(try XCTUnwrap(second.recoveredLog).contains("shape=main_stall"), "the earlier figures are still there")
        second.clearRecovered()
        XCTAssertNil(try relaunch(), "sent: nothing is repeated")
    }

    func testRouteAndTopInsetAreRecordedAsNumbers() throws {
        let watch = try launch()
        watch.route(tab: 2, depth: 1, top: 1)
        tick += 200_000_000
        watch.topInset(9_800); watch.topInset(9_800); watch.topInset(11_200)
        tick += 3_000_000_000; watch.watch()
        let log = try XCTUnwrap(try relaunch())
        for line in ["route_tab=2", "route_depth=1", "route_top=1", "route_age_ms=3200", "top_inset_cpt=11200", "inset_changes=2", "inset_change_age_ms=3000"] {
            XCTAssertTrue(log.split(separator: "\n").contains(Substring(line)), "\(line) in \(log)")
        }
    }

    func testPayloadIsNumbersAndFixedWordsOnly() throws {
        let watch = try launch()
        watch.enter(rows: 100, contentHeight: 5000, offsetY: 4200, width: 393, height: 700, bottomInset: 80)
        tick += 2_000_000_000; watch.watch()
        let log = try XCTUnwrap(try relaunch())
        for line in log.split(separator: "\n") {
            XCTAssertNotNil(line.wholeMatch(of: /[a-z_]+=(-?[0-9]+|[a-z_]+)/), "数値と固定語だけ: \(line)")
        }
    }

    func testRecoveredFiguresReachTheExistingReportPath() throws {
        let watch = try launch()
        watch.enter(rows: 100, contentHeight: 5000, offsetY: 4200, width: 393, height: 700, bottomInset: 80)
        tick += 2_000_000_000; watch.watch()
        var reports: [(String, String, String, String)] = []
        let diagnostics = BellDiagnostics { code, module, version, log in reports.append((code, module, version, log)) }
        diagnostics.layoutWatch = try launch()
        diagnostics.layoutWatch?.now = { [unowned self] in tick }
        MainActor.assumeIsolated { diagnostics.configure(serverURL: nil) }
        MainActor.assumeIsolated { diagnostics.configure(serverURL: nil) }
        XCTAssertEqual(reports.count, 1, "1起動で1回だけ送る")
        XCTAssertEqual(reports.first?.0, "IOS_HANG")
        XCTAssertEqual(reports.first?.1, "app")
        XCTAssertTrue(reports.first?.3.contains("source=layout_watch") ?? false)
    }

    /// 配置の外で時間を使う周回：配置内の合計は1秒未満でも、停止中に何回走ったかが残る。
    func testAStallCarriesThePassesRunWhileTheMainQueueWasSilent() throws {
        let watch = try launch()
        for _ in 0..<5 { pass(watch, ms: 1) }
        watch.probed()
        for _ in 0..<300 {
            watch.hostPass(width: 393, height: 700)
            watch.offset(10); watch.offset(10.34); watch.offset(10.34)
            pass(watch, ms: 1); tick += 20_000_000
        }
        watch.watch()
        let lines = try XCTUnwrap(try relaunch()).split(separator: "\n")
        for line in ["shape=main_stall", "passes_since_main_alive=300", "host_passes_since_main_alive=300",
                     "offset_sets_since_main_alive=600", "passes_in_launch=305", "burst_passes=305", "host_size_changes=1"] {
            XCTAssertTrue(lines.contains(Substring(line)), "\(line) in \(lines)")
        }
    }

    func testAKillInsideTheFirstPassOfABurstReportsNoWallTimeAndNoFinishedPass() throws {
        let watch = try launch()
        watch.enter(rows: 10, contentHeight: 100, offsetY: 0, width: 393, height: 700, bottomInset: 0)
        tick += 3_000_000_000; watch.watch()
        let lines = try XCTUnwrap(try relaunch()).split(separator: "\n")
        XCTAssertTrue(lines.contains("shape=unfinished_layout"), "\(lines)")
        XCTAssertTrue(lines.contains("burst_wall_ms=0"), "\(lines)")
        XCTAssertTrue(lines.contains("last_pass_age_ms=-1"), "\(lines)")
    }

    /// A,A,B の繰り返しでも直前の異なる値が残り、1pt未満の往復も見える。非有限の値は0。
    func testTheLastTwoDistinctSizesAndSurroundingsSurvive() throws {
        let watch = try launch()
        for height: CGFloat in [678, 678, 678.34, 678.34] {
            watch.enter(rows: 10, contentHeight: .nan, offsetY: 0, width: 393, height: height, bottomInset: 0)
            tick += 1_000_000; watch.exit()
        }
        watch.surroundings(safeTop: 82, safeBottom: 34, window: CGSize(width: 466, height: 678))
        watch.adjustedTop(1800)
        tick += 3_000_000_000; watch.watch()
        let lines = try XCTUnwrap(try relaunch()).split(separator: "\n")
        for line in ["list_h_cpt=67834", "prev_list_h_cpt=67800", "content_h_cpt=0", "safe_top_cpt=8200", "safe_changes=1",
                     "window_w_pt=466", "window_h_pt=678", "adjusted_top_cpt=1800", "adjusted_top_changes=1"] {
            XCTAssertTrue(lines.contains(Substring(line)), "\(line) in \(lines)")
        }
    }

    @MainActor
    func testTheHostSizesTheFlippedListByBoundsAndCenterAndKeepsItsOffset() {
        let list = ConversationCollectionView(frame: .zero, collectionViewLayout: NewestFirstLayout())
        list.transform = NewestFirstLayout.flip
        let host = ConversationListView(list: list)
        // A following list: the offset rests on the inset edge, which UIKit keeps only when the inset allows it.
        list.contentInset.top = 18
        list.contentOffset.y = -18
        for size in [CGSize(width: 382, height: 500), CGSize(width: 382, height: 320), .zero] {
            host.frame = CGRect(origin: .zero, size: size)
            host.fitList()
            XCTAssertEqual(list.bounds.size, size)
            XCTAssertEqual(list.center, CGPoint(x: size.width / 2, y: size.height / 2))
            XCTAssertEqual(list.bounds.origin.y, -18)
            XCTAssertEqual(list.transform, NewestFirstLayout.flip)
        }
    }

    /// 通常の経路の重さ：1回の配置あたり enter + 30セル + exit。実機・シミュレータの実測は別に記録する。
    func testOrdinaryPathCostPerPass() throws {
        let watch = try XCTUnwrap(LayoutWatch(path: path, startsWatcher: false))
        let passes = 200_000
        let start = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW)
        for _ in 0..<passes {
            watch.enter(rows: 100, contentHeight: 5000, offsetY: 4200, width: 393, height: 700, bottomInset: 80)
            for _ in 0..<30 { watch.applied() }
            watch.exit()
        }
        let perPassNs = Double(clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) - start) / Double(passes)
        print("LAYOUTWATCH_COST_NS_PER_PASS=\(perPassNs)")
        XCTAssertLessThan(perPassNs, 20_000, "Debugビルドでも1回の配置（実測で100ms以上）の0.02%未満")
    }
}
