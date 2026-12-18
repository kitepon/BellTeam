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

    /// 連なりの原因の見分け：内容高さ・境界・位置の変化、ピンの移動、測り直しだけの周を数える。
    func testBurstCountersTellTheTriggersApart() throws {
        let w = try launch()
        func pass(content: CGFloat, offset: CGFloat, measured: Int, pin: Bool) {
            w.enter(rows: 100, contentHeight: content, offsetY: offset, width: 393, height: 700, bottomInset: 80)
            for _ in 0..<measured { w.measured() }
            if pin { w.pinMoved(distance: 1.25) }
            tick += 40_000_000; w.exit(); tick += 1_000_000
        }
        pass(content: 5000, offset: 4200, measured: 0, pin: false)
        for i in 0..<30 {
            // 測り直しで内容高さが1ptずつ揺れ、ピンが毎回位置を動かし、境界は動かない。
            pass(content: 5000 + CGFloat(i % 2 == 0 ? 1 : 0), offset: 4200 + CGFloat(i % 2 == 0 ? 1 : 0), measured: 8, pin: true)
        }
        let log = try XCTUnwrap(try relaunch())
        XCTAssertTrue(log.contains("shape=sequential_layouts"), log)
        XCTAssertTrue(log.contains("burst_passes=31"), log)
        XCTAssertTrue(log.contains("burst_content_changed=31"), "最初の周（0から）と、毎周の1pt揺れ。\(log)")
        XCTAssertTrue(log.contains("burst_bounds_changed=1"), "最初の周だけ")
        XCTAssertTrue(log.contains("burst_width_changed=1"), "幅も最初の周だけ（高さだけの変化は bounds − width）")
        XCTAssertTrue(log.contains("burst_wall_ms=1270"), "31周×40ms＋隙間30×1ms。\(log)")
        XCTAssertTrue(log.contains("burst_offset_changed=31"), log)
        XCTAssertTrue(log.contains("burst_pin_moves=30"), log)
        XCTAssertTrue(log.contains("burst_measured_passes=30"), log)
        XCTAssertTrue(log.contains("last_pin_distance_cpt=125"), log)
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

    @MainActor
    func testPinToBottomSkipsRepeatedSameTargetAfterBoundsBounce() {
        let layout = FixedContentHeightLayout(height: 136_731)
        let view = ConversationCollectionView(frame: CGRect(x: 0, y: 0, width: 382, height: 145), collectionViewLayout: layout)
        view.contentInset.bottom = 18
        view.contentOffset = CGPoint(x: 0, y: 136_602)

        XCTAssertTrue(view.pinToBottom())
        XCTAssertEqual(view.contentOffset.y, 136_604, accuracy: 0.01)

        // Simulate bounds bounce (145 -> 147 -> 145) clamping offset back to 136602 with unchanged content/inset/target.
        view.contentOffset = CGPoint(x: 0, y: 136_602)
        XCTAssertFalse(view.pinToBottom(), "同一の(内容高さ・下余白・移動先)への再移動を繰り返さない")
        XCTAssertEqual(view.contentOffset.y, 136_602, accuracy: 0.01)

        // New content growth must still follow the newest edge.
        layout.fixedContentHeight = 136_800
        XCTAssertTrue(view.pinToBottom())
        XCTAssertEqual(view.contentOffset.y, 136_673, accuracy: 0.01)

        // Explicit reset (user scroll / scrollToBottom) allows pinning to the same target again.
        view.contentOffset = CGPoint(x: 0, y: 136_670)
        view.resetPinTarget()
        XCTAssertTrue(view.pinToBottom())
        XCTAssertEqual(view.contentOffset.y, 136_673, accuracy: 0.01)
    }
}

private final class FixedContentHeightLayout: UICollectionViewLayout {
    var fixedContentHeight: CGFloat
    init(height: CGFloat) { self.fixedContentHeight = height; super.init() }
    @available(*, unavailable) required init?(coder: NSCoder) { fatalError() }
    override var collectionViewContentSize: CGSize {
        CGSize(width: collectionView?.bounds.width ?? 382, height: fixedContentHeight)
    }
}
