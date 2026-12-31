import SwiftUI
import XCTest
@testable import BellBot

@MainActor
final class WorkGraphModelTests: XCTestCase {
    private func node(_ id: String, _ state: String = "working") -> WorkGraphNode {
        WorkGraphNode(botId: id, name: id, color: "violet", avatarVersion: "", state: state, activeSince: nil)
    }

    private func edge(_ from: String, _ to: String, id: String? = nil, label: String? = "依頼") -> WorkGraphEdge {
        WorkGraphEdge(id: id ?? "\(from)>\(to)", requestId: from, from: from, to: to, label: label, state: "running")
    }

    func testClockIsFastWhileMovingAndSlowOnceSettled() {
        let model = WorkGraphModel()
        let size = CGSize(width: 800, height: 600)
        model.step(now: 0, size: size, insets: EdgeInsets())
        model.apply(WorkGraphSnapshot(epoch: "e1", version: 1, degraded: [], nodes: [node("a"), node("b")], edges: [edge("a", "b")]), at: 0)
        XCTAssertTrue(model.fast, "変化が届いたらすぐ1秒30回")
        for t in stride(from: 1.0 / 60, to: 12.0, by: 1.0 / 60) { model.step(now: t, size: size, insets: EdgeInsets()) }
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertFalse(model.fast, "αが床に落ち、入場・線の伸びも終われば1秒2回")
        model.apply(WorkGraphBatch(epoch: "e1", version: 2, degraded: [], changes: [.memberLeave("b")]), at: 12)
        XCTAssertTrue(model.fast)
    }

    func testOnlyMembersAndNewPairsMoveASettledLayout() async {
        let size = CGSize(width: 900, height: 600)
        let model = settled(["a", "b", "c", "d"].map { node($0) }, [edge("a", "b")], size: size)
        XCTAssertEqual(model.heat, 0)
        let kept = model.bodies.mapValues(\.position)
        // Class C: label, state and another edge in a connected pair leave every position alone.
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [],
                                   changes: [.memberUpdate(node("c", "linked")), .edgeStart(edge("b", "a"))]), at: 11)
        model.step(now: 11.1, size: size, insets: EdgeInsets())
        XCTAssertEqual(model.heat, 0)
        XCTAssertEqual(model.bodies.mapValues(\.position), kept)
        // Class B: a new pair is laid out off screen and glides there.
        model.apply(WorkGraphBatch(epoch: "e", version: 3, degraded: [], changes: [.edgeStart(edge("c", "d"))]), at: 12)
        XCTAssertEqual(model.heat, 0)
        XCTAssertNotEqual(model.bodies.mapValues(\.position), kept)
        for (id, body) in model.bodies {
            XCTAssertEqual(model.drawPosition(body, at: 12).x, kept[id]?.x ?? 0, accuracy: 0.6)
        }
        // Class A.
        model.apply(WorkGraphBatch(epoch: "e", version: 4, degraded: [], changes: [.memberLeave("d")]), at: 13)
        XCTAssertEqual(model.heat, 1)
    }

    func testClockStopsWhenNobodyWorks() async {
        let model = settled([node("a", "linked"), node("b", "linked")], [edge("a", "b")])
        await Task.yield()
        await MainActor.run {}
        XCTAssertTrue(model.still)
        model.wake()
        XCTAssertFalse(model.still)
    }

    func testSnapshotThenBatchAppliesInOrderAndReconnectKeepsPositions() {
        let model = WorkGraphModel()
        model.step(now: 0, size: CGSize(width: 800, height: 600), insets: EdgeInsets())
        model.apply(WorkGraphSnapshot(epoch: "e1", version: 1, degraded: [], nodes: [node("a"), node("b", "linked")], edges: [edge("a", "b")]), at: 0)
        XCTAssertEqual(model.connection, .live)
        XCTAssertEqual(Set(model.order), ["a", "b"])
        model.apply(WorkGraphBatch(epoch: "e1", version: 2, degraded: [],
                                   changes: [.memberEnter(node("c")), .edgeStart(edge("c", "a")), .edgeEnd("a>b"), .memberLeave("b")]), at: 1)
        XCTAssertNotNil(model.bodies["b"]?.leavingAt, "leaveは飛び去る動きの間だけ残る")
        XCTAssertNotNil(model.lines["a>b"]?.endedAt)
        XCTAssertNotNil(model.lines["c>a"])
        for t in stride(from: 1.0, to: 3.0, by: 1.0 / 60) { model.step(now: t, size: CGSize(width: 800, height: 600), insets: EdgeInsets()) }
        XCTAssertNil(model.bodies["b"], "0.6秒の退場の後に消える")
        XCTAssertNil(model.lines["a>b"])
        let kept = model.bodies["a"]?.position
        // 再接続後のsnapshotは差分で描き、両方にいるnodeは位置を保つ。
        model.apply(WorkGraphSnapshot(epoch: "e2", version: 1, degraded: ["queue"], nodes: [node("a"), node("c")], edges: []), at: 3)
        XCTAssertEqual(model.bodies["a"]?.position, kept)
        XCTAssertTrue(model.degraded)
        XCTAssertNotNil(model.lines["c>a"]?.endedAt)
    }

    func testClockStopsOnlyAfterTheLastLeaveAndRestartsOnChange() async {
        let model = WorkGraphModel()
        let size = CGSize(width: 800, height: 600)
        func settle() async { await Task.yield(); await MainActor.run {} }
        model.apply(WorkGraphSnapshot(epoch: "e", version: 1, degraded: [], nodes: [node("a"), node("b")], edges: [edge("a", "b")]), at: 0)
        model.step(now: 0, size: size, insets: EdgeInsets())
        await settle()
        XCTAssertFalse(model.still, "メンバーがいる間は動き続ける")
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeEnd("a>b"), .memberLeave("a"), .memberLeave("b")]), at: 1)
        model.step(now: 1.3, size: size, insets: EdgeInsets())
        await settle()
        XCTAssertFalse(model.still, "退場の0.6秒の間は止めない")
        model.step(now: 1.7, size: size, insets: EdgeInsets())
        await settle()
        XCTAssertTrue(model.still, "退場と線の消える動きが終われば止める")
        model.apply(WorkGraphBatch(epoch: "e", version: 3, degraded: [], changes: [.memberEnter(node("c"))]), at: 2)
        XCTAssertFalse(model.still, "変化が届いたらすぐ動かす")
    }

    func testLayoutStaysInsideAndApartWithManyMembers() {
        let model = WorkGraphModel()
        let size = CGSize(width: 390, height: 760)
        model.step(now: 0, size: size, insets: EdgeInsets())
        let ids = (0..<24).map { "m\($0)" }
        model.apply(WorkGraphSnapshot(epoch: "e", version: 1, degraded: [], nodes: ids.map { node($0) },
                                      edges: (0..<10).map { edge(ids[$0], ids[($0 * 7 + 3) % 24]) }), at: 0)
        for t in stride(from: 0.0, to: 20.0, by: 1.0 / 60) { model.step(now: t, size: size, insets: EdgeInsets()) }
        let side = model.side(for: 24)
        XCTAssertLessThan(side, 56, "人数が多いと小さくする")
        XCTAssertGreaterThanOrEqual(side, 36)
        let points = ids.compactMap { model.bodies[$0]?.position }
        for p in points {
            XCTAssertTrue(p.x >= 24 + side / 2 - 0.5 && p.x <= size.width - 24 - side / 2 + 0.5, "\(p)")
            XCTAssertTrue(p.y >= 24 + side / 2 - 0.5 && p.y <= size.height - 24 - side / 2 + 0.5, "\(p)")
        }
        var closest = CGFloat.infinity
        for (i, a) in points.enumerated() { for b in points[(i + 1)...] { closest = min(closest, hypot(a.x - b.x, a.y - b.y)) } }
        XCTAssertGreaterThan(closest, side, "アイコンが重ならない")
    }

    // MARK: Uncrossing swaps（期待値はlayout-sim.mjsのcrossings()/bestSwap()を同じ配置で実行して写した）

    private func points(_ xy: [(CGFloat, CGFloat)]) -> [CGPoint] { xy.map { CGPoint(x: $0.0, y: $0.1) } }

    func testCrossingsAndBestSwapMatchTheReferenceSimulation() {
        let square = points([(0, 0), (100, 0), (0, 100), (100, 100)])
        XCTAssertEqual(WorkGraphModel.crossings(square, [(0, 3), (1, 2)]), 1)
        XCTAssertEqual(WorkGraphModel.crossings(square, [(0, 3), (3, 0), (1, 2)]), 1, "A→BとB→Aは1本")
        let swap = WorkGraphModel.bestSwap(square, [(0, 3), (1, 2)])
        XCTAssertEqual([swap?.pair.0, swap?.pair.1], [0, 1])
        XCTAssertEqual(swap?.gain, 1)
        let parallel = points([(0, 0), (100, 0), (0, 50), (100, 50)])
        XCTAssertEqual(WorkGraphModel.crossings(parallel, [(0, 1), (2, 3)]), 0)
        XCTAssertNil(WorkGraphModel.bestSwap(parallel, [(0, 1), (2, 3)]), "交差が無ければ入れ替えない")
        // 端を共有する線は交差に数えない。
        XCTAssertEqual(WorkGraphModel.crossings(square, [(0, 3), (0, 2)]), 0)
        // 5人全結合は0にならない：5本の交差が残り、1回の入れ替えでは減らない。
        let clique = points([(0, 0), (200, 0), (300, 150), (100, 300), (-100, 150)])
        let all = [(0, 1), (0, 2), (0, 3), (0, 4), (1, 2), (1, 3), (1, 4), (2, 3), (2, 4), (3, 4)]
        XCTAssertEqual(WorkGraphModel.crossings(clique, all), 5)
        XCTAssertNil(WorkGraphModel.bestSwap(clique, all))
    }

    /// 同数の組が4つ（(0,2)(0,3)(1,2)(1,3)、どれも1減る）あっても、番号順で最初の(0,2)を選ぶ。
    func testBestSwapTieGoesToTheFirstPair() {
        let swap = WorkGraphModel.bestSwap(points([(0, 0), (100, 100), (100, 0), (0, 100)]), [(0, 1), (2, 3)])
        XCTAssertEqual([swap?.pair.0, swap?.pair.1], [0, 2])
        XCTAssertEqual(swap?.gain, 1)
    }

    // MARK: Clearance（期待値はlayout-sim.mjsの同じ関数を同じ配置で実行して写した。札の四角だけはAppleの`chipFrame`（尖りを含む）に置き換えて実行）

    /// sim の`nodeBox`（S 56、nameHeight 18、広げない）を中心からの相対にした四角。nameHeight 50なら高さ108。
    private func simBox(nameHeight: CGFloat = 18) -> CGRect { CGRect(x: -44.8, y: -28, width: 89.6, height: 58 + nameHeight) }

    private func assertForces(_ got: [CGVector], _ want: [(CGFloat, CGFloat)], _ message: String = "", line: UInt = #line) {
        XCTAssertEqual(got.count, want.count, line: line)
        for (g, w) in zip(got, want) {
            XCTAssertEqual(g.dx, w.0, accuracy: 1e-7, message, line: line)
            XCTAssertEqual(g.dy, w.1, accuracy: 1e-7, message, line: line)
        }
    }

    func testSegmentHitsBoxMatchesTheReferenceSimulation() {
        let box = CGRect(x: 0, y: 0, width: 10, height: 10)
        func hits(_ a: (CGFloat, CGFloat), _ b: (CGFloat, CGFloat)) -> Bool {
            WorkGraphModel.segmentHitsBox(CGPoint(x: a.0, y: a.1), CGPoint(x: b.0, y: b.1), box)
        }
        XCTAssertTrue(hits((-5, 5), (15, 5)), "通り抜ける線")
        XCTAssertFalse(hits((-5, 15), (15, 15)), "上を通る線")
        XCTAssertTrue(hits((5, 5), (50, 50)), "中から出る線")
        XCTAssertFalse(hits((-5, -5), (15, -5)))
        XCTAssertFalse(hits((11, -5), (11, 15)), "縦の線が横に外れる")
    }

    func testClearancePushesAnUnrelatedMemberOffTheLineLikeTheSimulation() {
        let a = CGPoint(x: 100, y: 300), b = CGPoint(x: 500, y: 300), edge = [(a: 0, b: 1, chip: CGSize?.none)]
        func run(_ c: CGPoint, nameHeight: CGFloat = 18) -> [CGVector] {
            WorkGraphModel.clearance([a, b, c], extents: Array(repeating: simBox(nameHeight: nameHeight), count: 3), edges: edge)
        }
        // Cは線の下。Cを下へkc、両端は上へ半分ずつ（最近点が真ん中）。
        assertForces(run(CGPoint(x: 300, y: 320)), [(0, -0.0015), (0, -0.0015), (0, 0.003)])
        // 最近点が左寄り（t = 0.3125）なら、近い端が多く受ける。
        assertForces(run(CGPoint(x: 150, y: 320)), [(0, -0.002625), (0, -0.000375), (0, 0.003)])
        // 箱の中心がちょうど線の上なら、線の法線へ。
        assertForces(run(CGPoint(x: 300, y: 290)), [(0, -0.0015), (0, -0.0015), (0, 0.003)])
        // 箱が線に入らなければ押さない。
        assertForces(run(CGPoint(x: 300, y: 420)), [(0, 0), (0, 0), (0, 0)])
        // 名前の高さが箱の高さを決める：線の上にいるCは、nameHeight 18では届かず、40では名前が線に届いて上へ押される。
        assertForces(run(CGPoint(x: 300, y: 240)), [(0, 0), (0, 0), (0, 0)])
        assertForces(run(CGPoint(x: 300, y: 240), nameHeight: 40), [(0, 0.0015), (0, 0.0015), (0, -0.003)])
    }

    func testBlockedChipLengthensItsEdgeAndPushesMembersLikeTheSimulation() {
        // 短い線（70pt）の札は、どのslotも自分の端に当たってふさがれる。
        let p = [CGPoint(x: 100, y: 300), CGPoint(x: 170, y: 300), CGPoint(x: 135, y: 250)]
        let boxes = Array(repeating: simBox(), count: 3)
        let chip = CGSize(width: 100, height: 30)
        XCTAssertNotNil(WorkGraphModel.blockedChip(p, boxes, 0, 1, chip))
        assertForces(WorkGraphModel.clearance(p, extents: boxes, edges: [(0, 1, chip)]), [(-0.003, 0.003), (0.003, 0.003), (0, -0.006)],
                     "端は線に沿って離れ、札に触れるCは札から離れる")
        assertForces(WorkGraphModel.clearance(p, extents: boxes, edges: [(0, 1, nil)]), [(0, 0.0015), (0, 0.0015), (0, -0.003)], "札が無ければ線の押しだけ")
        // 長い線の札は空きslotがありふさがれない。
        let far = [CGPoint(x: 100, y: 300), CGPoint(x: 700, y: 300)]
        XCTAssertNil(WorkGraphModel.blockedChip(far, [simBox(), simBox()], 0, 1, chip))
    }

    func testEveryBlockedChipActsWhenTwoRequestsRunBetweenTheSamePair() {
        // A→BとB→Aの札はそれぞれ押す。Dに触れるのは大きい方（B→A）の札だけ。線の押しは二人で1回。
        let p = [CGPoint(x: 100, y: 300), CGPoint(x: 170, y: 300), CGPoint(x: 240, y: 270)]
        let boxes = Array(repeating: simBox(), count: 3)
        let small = CGSize(width: 100, height: 30), large = CGSize(width: 200, height: 30)
        XCTAssertNotNil(WorkGraphModel.blockedChip(p, boxes, 0, 1, small))
        XCTAssertNotNil(WorkGraphModel.blockedChip(p, boxes, 1, 0, large))
        // 各札が自分の端に触れて線を伸ばす（-0.003ずつ、計-0.006）。Dは大きい札の中心から押され、両端が半分ずつ受ける。
        assertForces(WorkGraphModel.clearance(p, extents: boxes, edges: [(0, 1, small), (1, 0, large)]),
                     [(-0.007499847, 0.000021426), (0.004500153, 0.000021426), (0.002999694, -0.000042853)],
                     "両方向の札が働く")
    }

    func testBestSwapCountsAnEdgeThroughAMemberAsOneCrossing() {
        let boxes = Array(repeating: simBox(), count: 4)
        let q = points([(0, 0), (400, 0), (200, 10), (200, 200)])
        XCTAssertNil(WorkGraphModel.bestSwap(q, [(0, 1)]), "交差は無い")
        let swap = WorkGraphModel.bestSwap(q, [(0, 1)], clear: boxes)
        XCTAssertEqual([swap?.pair.0, swap?.pair.1], [0, 2])
        XCTAssertEqual(swap?.gain, 1, "線が通るメンバーを1交差に数える")
        // 名前の高さで箱が変わる：メンバーが線の上にいて、nameHeight 18では名前が線に届かず、50では届く。
        let r = points([(0, 0), (400, 0), (200, -60), (200, 200)])
        XCTAssertNil(WorkGraphModel.bestSwap(r, [(0, 1)], clear: boxes))
        let tall = WorkGraphModel.bestSwap(r, [(0, 1)], clear: Array(repeating: simBox(nameHeight: 50), count: 4))
        XCTAssertEqual([tall?.pair.0, tall?.pair.1], [0, 2])
        XCTAssertEqual(tall?.gain, 1)
    }

    /// a=左上 b=右上 c=左下 d=右下。a>dとb>cが交差する。
    private func crossedModel() -> WorkGraphModel {
        let model = WorkGraphModel()
        model.apply(WorkGraphSnapshot(epoch: "e", version: 1, degraded: [], nodes: ["a", "b", "c", "d"].map { node($0) },
                                      edges: [edge("a", "d"), edge("b", "c")]), at: -10)
        let spots: [String: CGPoint] = ["a": CGPoint(x: 100, y: 100), "b": CGPoint(x: 300, y: 100), "c": CGPoint(x: 100, y: 300), "d": CGPoint(x: 300, y: 300)]
        for (id, spot) in spots {
            model.bodies[id]?.position = spot
            model.bodies[id]?.velocity = CGVector(dx: spot.x / 1000, dy: spot.y / 1000)
            model.bodies[id]?.enteredAt = -10
        }
        return model
    }

    func testUncrossSwapsPositionAndVelocityOfTheBestPair() {
        let model = crossedModel()
        model.uncross(at: 0)
        XCTAssertEqual(model.bodies["a"]?.position, CGPoint(x: 300, y: 100))
        XCTAssertEqual(model.bodies["b"]?.position, CGPoint(x: 100, y: 100))
        XCTAssertEqual(model.bodies["a"]?.velocity, CGVector(dx: 0.3, dy: 0.1))
        XCTAssertEqual(model.bodies["b"]?.velocity, CGVector(dx: 0.1, dy: 0.1))
        XCTAssertEqual(model.bodies["c"]?.position, CGPoint(x: 100, y: 300))
        XCTAssertNil(model.bodies["c"]?.glideFrom)
        XCTAssertNotNil(model.bodies["a"]?.glideFrom)
        model.uncross(at: 1)
        XCTAssertEqual(model.bodies["a"]?.position, CGPoint(x: 300, y: 100), "交差が無くなれば入れ替えない")
    }

    func testLeavingMemberTakesNoPartInUncrossing() {
        let model = crossedModel()
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.memberLeave("b")]), at: 0)
        model.uncross(at: 0)
        XCTAssertEqual(model.bodies["a"]?.position, CGPoint(x: 100, y: 100))
        XCTAssertEqual(model.bodies["c"]?.position, CGPoint(x: 100, y: 300))
        XCTAssertNil(model.bodies["a"]?.glideFrom)
    }

    func testStepChecksEvery30FramesAndKeepsHeat() {
        let size = CGSize(width: 800, height: 800)
        let model = crossedModel(), twin = WorkGraphModel()
        twin.apply(WorkGraphSnapshot(epoch: "e", version: 1, degraded: [], nodes: ["a", "b", "c", "d"].map { node($0) }, edges: []), at: -10)
        model.step(now: 0, size: size, insets: EdgeInsets())
        twin.step(now: 0, size: size, insets: EdgeInsets())
        for k in 1...14 {
            model.step(now: Double(k) / 30, size: size, insets: EdgeInsets())
            twin.step(now: Double(k) / 30, size: size, insets: EdgeInsets())
        }
        XCTAssertTrue(model.bodies.values.allSatisfy { $0.glideFrom == nil }, "28コマではまだ検査しない")
        model.step(now: 15.0 / 30, size: size, insets: EdgeInsets())
        twin.step(now: 15.0 / 30, size: size, insets: EdgeInsets())
        XCTAssertEqual(model.bodies.values.filter { $0.glideFrom != nil }.count, 2, "30コマで1組だけ入れ替える")
        XCTAssertEqual(model.heat, twin.heat, accuracy: 1e-12, "αは変えない")
    }

    func testSwappedMemberGlidesOver700msAndEnteringMemberDoesNot() {
        let model = crossedModel()
        model.bodies["b"]?.enteredAt = 0 // 入場中は滑らせず、入場の補間のまま新しい位置へ向かう
        model.uncross(at: 0)
        guard let a = model.bodies["a"] else { return XCTFail() }
        XCTAssertEqual(model.drawPosition(a, at: 0).x, 100, accuracy: 1e-9, "入れ替えた瞬間は元の描いた位置")
        let k = WorkGraphModel.bezier(0.5, 0.2, 0.8, 0.2, 1)
        XCTAssertEqual(model.drawPosition(a, at: 0.35).x, 100 + 200 * k, accuracy: 1e-9)
        XCTAssertEqual(model.drawPosition(a, at: 0.7).x, 300, accuracy: 1e-9)
        XCTAssertEqual(model.appearance(a, at: 0.35).opacity, 1)
        XCTAssertNil(model.bodies["b"]?.glideFrom)
    }

    func testReduceMotionFadesOutAndInInsteadOfGliding() {
        let model = crossedModel()
        model.reduceMotion = true
        model.uncross(at: 0)
        guard let a = model.bodies["a"] else { return XCTFail() }
        XCTAssertEqual(model.appearance(a, at: 0.05).point, CGPoint(x: 100, y: 100))
        XCTAssertEqual(model.appearance(a, at: 0.05).opacity, 0.5, accuracy: 1e-9)
        XCTAssertEqual(model.appearance(a, at: 0.1).opacity, 0, accuracy: 1e-9)
        XCTAssertEqual(model.appearance(a, at: 0.15).point, CGPoint(x: 300, y: 100))
        XCTAssertEqual(model.appearance(a, at: 0.15).opacity, 0.5, accuracy: 1e-9)
        XCTAssertEqual(model.appearance(a, at: 0.2).opacity, 1)
    }

    /// behavior-spec.mdの参照シミュレーション（layout-sim.mjs）どおり、8〜30人で縦横とも約9割に広がる。
    func testLayoutFillsBothAxesLikeTheReferenceSimulation() {
        for (size, count) in [(CGSize(width: 1000, height: 668), 16), (CGSize(width: 393, height: 688), 8), (CGSize(width: 818, height: 1048), 30)] {
            let model = WorkGraphModel()
            model.step(now: 0, size: size, insets: EdgeInsets())
            let ids = (0..<count).map { "n\($0)" }
            model.apply(WorkGraphSnapshot(epoch: "e", version: 1, degraded: [], nodes: ids.map { node($0) },
                                          edges: (1..<count).filter { $0 % 2 == 0 }.map { edge(ids[$0 / 2], ids[$0]) }), at: 0)
            for t in stride(from: 0.0, to: 15.0, by: 1.0 / 60) { model.step(now: t, size: size, insets: EdgeInsets()) }
            let d = model.drawable, s = model.side(for: count), name = BellTheme.listNameFontSize * 1.4
            let xs = ids.compactMap { model.bodies[$0]?.position.x }, ys = ids.compactMap { model.bodies[$0]?.position.y }
            let fillX = ((xs.max() ?? 0) - (xs.min() ?? 0) + s) / d.width
            let fillY = ((ys.max() ?? 0) - (ys.min() ?? 0) + s + name) / d.height
            XCTAssertTrue((0.84...0.98).contains(fillX), "\(size) n=\(count) fillX=\(fillX)")
            XCTAssertTrue((0.84...0.98).contains(fillY), "\(size) n=\(count) fillY=\(fillY)")
        }
    }

    /// 旧本体の404では止まらず、遅い間隔で確かめ直し、本体が入れ替わった後のsnapshotで描き始める。
    func testUnsupportedServerKeepsCheckingAndGoesLiveAfterSwap() async throws {
        WorkGraphProtocol.responses = [(404, "application/json", #"{"error":"NOT_FOUND"}"#),
                                       (200, "text/event-stream", "event: snapshot\ndata: {\"epoch\":\"e\",\"version\":1,\"degraded\":[],\"nodes\":[],\"edges\":[]}\n\n")]
        WorkGraphProtocol.requests = 0
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [WorkGraphProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let api = BellAPI(baseURL: URL(string: "https://work-graph.test.invalid")!, session: session,
                          diagnostics: BellDiagnostics(onReport: { _, _, _, _ in }), cookieStorage: configuration.httpCookieStorage!)
        let model = WorkGraphModel()
        model.unsupportedRetry = .milliseconds(50)
        let run = Task { await model.run(api: api) }
        defer { run.cancel() }
        var sawUnsupported = false
        for _ in 0..<100 where model.connection != .live {
            if model.connection == .unsupported { sawUnsupported = true }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(sawUnsupported, "404の間は未対応を表示する")
        XCTAssertEqual(model.connection, .live, "入れ替わった本体のsnapshotで描き始める")
        XCTAssertGreaterThanOrEqual(WorkGraphProtocol.requests, 2)
    }

    private func settled(_ nodes: [WorkGraphNode], _ edges: [WorkGraphEdge] = [], size: CGSize = CGSize(width: 900, height: 600)) -> WorkGraphModel {
        let model = WorkGraphModel()
        model.step(now: 0, size: size, insets: EdgeInsets())
        model.apply(WorkGraphSnapshot(epoch: "e", version: 1, degraded: [], nodes: nodes, edges: edges), at: 0)
        for t in stride(from: 0.0, to: 10.0, by: 1.0 / 60) { model.step(now: t, size: size, insets: EdgeInsets()) }
        return model
    }

    private func center(_ rect: CGRect) -> CGPoint { CGPoint(x: rect.midX, y: rect.midY) }

    /// アイコンと名前のタップ範囲は、描いた大きさが44ptより小さくても44pt四方ある（behavior-spec.md「Tap or click on a member」）。
    func testTapTargetIsAtLeast44PointsAroundAvatarAndName() throws {
        XCTAssertEqual(WorkGraphModel.tapTarget(CGRect(x: 100, y: 100, width: 36, height: 36)), CGRect(x: 96, y: 96, width: 44, height: 44))
        XCTAssertEqual(WorkGraphModel.tapTarget(CGRect(x: 0, y: 0, width: 123, height: 21)), CGRect(x: 0, y: -11.5, width: 123, height: 44))
        XCTAssertEqual(WorkGraphModel.tapTarget(CGRect(x: 0, y: 0, width: 60, height: 60)), CGRect(x: 0, y: 0, width: 60, height: 60))
        // 24人で小さくなったアイコンでも、中心から22pt手前は当たり、外は当たらない。
        let ids = (0..<24).map { "m\($0)" }
        let model = settled(ids.map { node($0) }, size: CGSize(width: 390, height: 760))
        let side = model.side(for: 24)
        XCTAssertLessThan(side, 56)
        var checked = 0
        for id in ids {
            let frames = model.frames(try XCTUnwrap(model.bodies[id]), at: 10)
            XCTAssertEqual(model.member(at: center(frames.avatar), now: 10), id)
            XCTAssertEqual(model.member(at: center(frames.name), now: 10), id)
            let reach = max(side, 44) / 2
            let up = CGPoint(x: frames.avatar.midX, y: frames.avatar.midY - reach + 0.5)
            // 隣のアイコン・名前と重なる所は確かめない（上に描いたnodeが勝つ）。
            if ids.allSatisfy({ other in other == id || model.bodies[other].map { body in
                let f = model.frames(body, at: 10)
                return !WorkGraphModel.tapTarget(f.avatar).insetBy(dx: -2, dy: -2).contains(up)
                    && !WorkGraphModel.tapTarget(f.name).insetBy(dx: -2, dy: -2).contains(up)
            } ?? true }) {
                XCTAssertEqual(model.member(at: up, now: 10), id)
                checked += 1
            }
        }
        XCTAssertGreaterThan(checked, 0)
    }

    /// 10pt未満の移動・500ms未満の押下だけがタップ。動いた後に戻ってもタップにしない。
    func testPressCountsAsTapOnlyUnderTenPointsAndFiveHundredMilliseconds() {
        let press = WorkGraphPress(botId: "a", start: CGPoint(x: 50, y: 50), time: 100)
        XCTAssertEqual(press.release(at: CGPoint(x: 59.9, y: 50), time: 100.499), "a")
        XCTAssertNil(press.release(at: CGPoint(x: 60, y: 50), time: 100.1), "10ptは動かした扱い")
        XCTAssertNil(press.release(at: CGPoint(x: 50, y: 50), time: 100.5), "500msは長押し")
        var wandered = press
        wandered.move(to: CGPoint(x: 50, y: 62))
        XCTAssertNil(wandered.release(at: CGPoint(x: 50, y: 50), time: 100.2))
        XCTAssertNil(WorkGraphPress(botId: nil, start: .zero, time: 0).release(at: .zero, time: 0.1), "空いた所は開かない")
        XCTAssertTrue(press.isTap(at: CGPoint(x: 59.9, y: 50), time: 100.499), "線のタップもメンバーと同じ基準")
        XCTAssertFalse(press.isTap(at: CGPoint(x: 60, y: 50), time: 100.1))
        XCTAssertFalse(press.isTap(at: CGPoint(x: 50, y: 50), time: 100.5))
    }

    /// 取り消された押下（@GestureStateがnilへ戻る）の後、同じ位置の新しい押下は新しいメンバーを開く。
    /// 最初の標本が既に10pt以上動いていれば、動いた扱い。
    func testFreshPressAtTheSamePointOpensTheNewMemberAndFirstSampleCountsMove() throws {
        let before = settled([node("a"), node("b")]), after = settled([node("c"), node("d")])
        // 同じ位置に、前はa、後はcがいる。
        var point: CGPoint?
        for x in stride(from: 100.0, to: 800, by: 10) {
            for y in stride(from: 100.0, to: 500, by: 10) where before.member(at: CGPoint(x: x, y: y), now: 10) == "a" && after.member(at: CGPoint(x: x, y: y), now: 10) == "c" {
                point = CGPoint(x: x, y: y)
            }
        }
        let p = try XCTUnwrap(point)
        var press: WorkGraphPress?
        before.updatePress(&press, start: p, location: p, time: 10)
        XCTAssertEqual(press?.botId, "a")
        press = nil // 取消: onEndedは来ず、@GestureStateが戻す
        after.updatePress(&press, start: p, location: p, time: 11)
        XCTAssertEqual(press?.botId, "c")
        XCTAssertEqual(press?.release(at: p, time: 11.1), "c")
        var wide: WorkGraphPress?
        after.updatePress(&wide, start: p, location: CGPoint(x: p.x + 10, y: p.y), time: 11)
        XCTAssertNil(wide?.release(at: p, time: 11.1), "最初の標本で10pt動いていれば開かない")
    }

    /// 線・札・空いた所の上では会話を開かない。
    func testEdgesLabelsAndEmptySpaceDoNotOpen() throws {
        let model = settled([node("a"), node("b")], [edge("a", "b")])
        let a = model.frames(try XCTUnwrap(model.bodies["a"]), at: 10), b = model.frames(try XCTUnwrap(model.bodies["b"]), at: 10)
        XCTAssertGreaterThan(hypot(a.avatar.midX - b.avatar.midX, a.avatar.midY - b.avatar.midY), 160, "線の中点がタップ範囲の外にある配置")
        XCTAssertNil(model.member(at: CGPoint(x: (a.avatar.midX + b.avatar.midX) / 2, y: (a.avatar.midY + b.avatar.midY) / 2), now: 10), "線")
        XCTAssertNil(model.member(at: CGPoint(x: 2, y: 2), now: 10), "空いた所")
        XCTAssertEqual(model.member(at: center(a.avatar), now: 10), "a")
    }

    /// 押した時にbotIdを決める。退場中のnodeも押せ、押してから離すまでにmember-leaveが来て消えても同じ会話を開く。
    func testPressKeepsBotIdWhileTheMemberLeaves() throws {
        let model = settled([node("a"), node("b")])
        let start = center(model.frames(try XCTUnwrap(model.bodies["a"]), at: 10).avatar)
        let press = model.press(at: start, time: 10)
        XCTAssertEqual(press.botId, "a")
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.memberLeave("a")]), at: 10.1)
        let leaving = try XCTUnwrap(model.bodies["a"])
        XCTAssertNotNil(leaving.leavingAt)
        XCTAssertEqual(model.member(at: center(model.frames(leaving, at: 10.15).avatar), now: 10.15), "a", "退場中も押せる")
        for t in stride(from: 10.1, to: 11.0, by: 1.0 / 60) { model.step(now: t, size: CGSize(width: 900, height: 600), insets: EdgeInsets()) }
        XCTAssertNil(model.bodies["a"])
        XCTAssertNil(model.member(at: start, now: 11))
        XCTAssertEqual(press.release(at: start, time: 10.3), "a")
    }

    /// 通知のタップと同じ経路で会話を開き、相関図から開いた時だけ戻ると相関図のタブへ帰る。
    func testOpeningFromTheGraphReturnsToItOnBack() {
        let store = AppStore()
        store.selectedTab = 4
        store.openConversation(.bot("bot-one"), returningTo: 4)
        XCTAssertEqual(store.selectedTab, 0)
        XCTAssertEqual(store.chatPath, [.bot("bot-one")])
        store.chatPath = []
        XCTAssertEqual(store.selectedTab, 4)
        store.openConversation(.bot("bot-two"))
        store.chatPath = []
        XCTAssertEqual(store.selectedTab, 0, "通知から開いた会話は会話一覧へ戻る")
        store.openConversation(.bot("bot-one"), returningTo: 4)
        store.selectedTab = 1
        store.selectedTab = 0
        store.chatPath = []
        XCTAssertEqual(store.selectedTab, 0, "別のタブへ移った後は帰り先を忘れる")
        // 縮んだiPadの戻るはchatPathを残して一覧の列へ移る。その時も相関図へ帰る。
        store.openConversation(.bot("bot-one"), returningTo: 4)
        XCTAssertTrue(store.returnFromConversation())
        XCTAssertEqual(store.selectedTab, 4)
        XCTAssertEqual(store.chatPath, [.bot("bot-one")])
        XCTAssertFalse(store.returnFromConversation(), "帰るのは1回だけ")
        store.openConversation(.bot("bot-two"))
        XCTAssertFalse(store.returnFromConversation(), "通知から開いた会話は一覧へ戻る")
        XCTAssertEqual(store.selectedTab, 0)
    }

    /// 線の上にいるアイコンは、線から押し出される（Owner：アイコンと線を重ねない）。
    func testNodeMovesOffALineItIsNotPartOf() {
        let model = WorkGraphModel()
        let size = CGSize(width: 900, height: 600)
        model.step(now: 0, size: size, insets: EdgeInsets())
        model.apply(WorkGraphSnapshot(epoch: "e", version: 1, degraded: [], nodes: [node("a"), node("b"), node("c")], edges: [edge("a", "b")]), at: 0)
        for t in stride(from: 0.0, to: 15.0, by: 1.0 / 60) { model.step(now: t, size: size, insets: EdgeInsets()) }
        guard let a = model.bodies["a"]?.position, let b = model.bodies["b"]?.position, let c = model.bodies["c"]?.position else { return XCTFail() }
        let ex = b.x - a.x, ey = b.y - a.y
        let t = min(1, max(0, ((c.x - a.x) * ex + (c.y - a.y) * ey) / (ex * ex + ey * ey)))
        let gap = hypot(c.x - (a.x + ex * t), c.y - (a.y + ey * t))
        XCTAssertGreaterThan(gap, model.side(for: 3) / 2, "アイコンが線に重ならない")
    }

    /// 札の文は切らずに折り返し、行の高さ16ptで行数ぶん伸びる（behavior-spec.md #733）。
    @MainActor
    func testLongLabelWrapsAtSixteenPointLines() {
        let long = String(repeating: "会話一覧の位置が飛ばないことを確かめる", count: 4)
        let width = WorkGraphView.labelMaxWidth - BellTheme.listDetailFontSize - 22
        let height = ceil(WorkGraphView.labelText(long).boundingRect(with: CGSize(width: width, height: .greatestFiniteMagnitude),
                                                                    options: .usesLineFragmentOrigin, context: nil).height)
        XCTAssertGreaterThan(height, WorkGraphView.labelLineHeight * 3, "長い文は複数行になる")
        XCTAssertEqual(height.truncatingRemainder(dividingBy: WorkGraphView.labelLineHeight), 0, "行の高さは16ptちょうど")
        let short = ceil(WorkGraphView.labelText("比較表を更新").boundingRect(with: CGSize(width: width, height: .greatestFiniteMagnitude),
                                                                     options: .usesLineFragmentOrigin, context: nil).height)
        XCTAssertEqual(short, WorkGraphView.labelLineHeight)
    }

    /// 札は依頼が始まった順（古い順）に置く。snapshotで同時に届いても、サーバーの`startedAt`の順になる（behavior-spec.md #738）。
    func testLabelOrderFollowsServerStartThenId() throws {
        let json = #"[{"id":"a","from":"x","to":"y","label":"新","state":"running","startedAt":"2026-11-09T10:02:00.000Z"},{"id":"b","from":"x","to":"z","label":null,"state":"running","startedAt":"2026-11-09T10:00:00.000Z"},{"id":"c","from":"y","to":"z","label":"同時","state":"running","startedAt":"2026-11-09T10:02:00.000Z"}]"#
        let edges = try JSONDecoder().decode([WorkGraphEdge].self, from: Data(json.utf8))
        XCTAssertNil(edges[1].label)
        let lines = edges.reversed().map { WorkGraphModel.Line(edge: $0, startedAt: 0) }
        XCTAssertEqual(WorkGraphModel.labelOrder(lines).map(\.edge.id), ["b", "a", "c"])
    }

    // MARK: Fork edges (README「Projection rules > Fork edge」/ behavior-spec.md「Fork edges」)

    private func decodeEdges(_ json: String) throws -> [WorkGraphEdge] { try JSONDecoder().decode([WorkGraphEdge].self, from: Data(json.utf8)) }

    /// `seat`は任意。fork（forkIdは文字列かnull）だけforkで、seatなし・型違い・未知のkind・文字列でないforkIdは本体の席。どれでも辺の読み込みは壊れない。
    func testForkSeatDecodesLeniently() throws {
        let base = #""from":"x","to":"y","label":"L","state":"running""#
        let edges = try decodeEdges("[" + [
            #"{"id":"a",\#(base),"seat":{"kind":"fork","forkId":"f-1"}}"#,
            #"{"id":"b",\#(base),"seat":{"kind":"fork","forkId":null}}"#,
            #"{"id":"c",\#(base)}"#,
            #"{"id":"d",\#(base),"seat":"fork"}"#,
            #"{"id":"e",\#(base),"seat":{"kind":"other","forkId":"f-1"}}"#,
            #"{"id":"f",\#(base),"seat":{"kind":"fork","forkId":7}}"#,
            #"{"id":"g",\#(base),"seat":null}"#,
            #"{"id":"h",\#(base),"seat":{"forkId":"f-1"}}"#,
        ].joined(separator: ",") + "]")
        XCTAssertEqual(edges.map(\.isFork), [true, true, false, false, false, false, false, false])
        XCTAssertEqual(edges[0].fork?.forkId, "f-1")
        XCTAssertNil(edges[1].fork?.forkId, "forkIdがnullのforkもfork")
        XCTAssertEqual(edges.map(\.label), Array(repeating: "L", count: 8), "ほかの項目は変わらない")
        // edge-start / edge-updateのedgeも同じ読み方。
        let change = try JSONDecoder().decode(WorkGraphChange.self, from: Data(#"{"type":"edge-start","edge":{"id":"a",\#(base),"seat":{"kind":"fork","forkId":"f-1"}}}"#.utf8))
        guard case .edgeStart(let started) = change else { return XCTFail("edge-start") }
        XCTAssertTrue(started.isFork)
    }

    /// 札の文は「分身：」＋labelの1つの文。本体の席はlabelのまま、labelがnull・空なら分身の辺でも札なし。
    func testForkChipTextIsOneTextAndNullLabelHasNoChip() throws {
        let fork = WorkGraphEdge(id: "f", requestId: "r", from: "a", to: "b", label: "設計を見て", state: "running", fork: WorkGraphForkSeat(forkId: nil))
        let main = edge("a", "b", label: "設計を見て")
        XCTAssertEqual(fork.chipText, "分身：設計を見て")
        XCTAssertEqual(main.chipText, "設計を見て")
        XCTAssertNil(WorkGraphEdge(id: "f", requestId: "r", from: "a", to: "b", label: nil, state: "running", fork: WorkGraphForkSeat(forkId: "x")).chipText)
        XCTAssertNil(WorkGraphEdge(id: "f", requestId: "r", from: "a", to: "b", label: "", state: "running", fork: WorkGraphForkSeat(forkId: "x")).chipText)
        // 「分身：」はlabelと一緒に測る（別の札・別の幅にしない）。
        XCTAssertEqual(WorkGraphView.chipSize("分身：設計を見て").width, WorkGraphView.chipSize(fork.chipText!).width)
        XCTAssertGreaterThan(WorkGraphView.chipSize(fork.chipText!).width, WorkGraphView.chipSize(main.chipText!).width)
        // layoutChipsが置く札の文も同じ。nullのlabelの分身の辺は札を作らない。
        let nullFork = WorkGraphEdge(id: "n", requestId: "r", from: "a", to: "c", label: nil, state: "running", fork: WorkGraphForkSeat(forkId: nil))
        let model = entering([node("a"), node("b"), node("c")], [fork, nullFork])
        model.layoutChips([straight("f"), straight("n", y: 3000)], size: chipSize, hover: nil, now: 1)
        XCTAssertEqual(drawn(model).map(\.text), ["分身：設計を見て"])
        XCTAssertNil(model.lines["n"]?.chip)
    }

    /// 分身の辺はメンバーを作業中にしない。`working`はサーバーの`node.state`だけで決まり、辺からは導かない（分身の辺の受け手は`linked`のまま）。
    func testForkEdgeDoesNotMakeAMemberWorking() {
        let model = WorkGraphModel()
        model.step(now: 0, size: CGSize(width: 800, height: 600), insets: EdgeInsets())
        let fork = WorkGraphEdge(id: "f", requestId: "r", from: "a", to: "b", label: "L", state: "running", fork: WorkGraphForkSeat(forkId: "x"))
        model.apply(WorkGraphSnapshot(epoch: "e", version: 1, degraded: [], nodes: [node("a"), node("b", "linked")], edges: [fork]), at: 0)
        XCTAssertEqual(model.lines["f"]?.edge.isFork, true)
        XCTAssertEqual(model.bodies["b"]?.node.working, false)
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeUpdate(fork)]), at: 1)
        XCTAssertEqual(model.bodies["b"]?.node.working, false)
        XCTAssertEqual(model.bodies["a"]?.node.working, true)
    }

    /// 破線（6pt線・4pt隙間）は分身の辺だけ。本体の席は実線。
    func testOnlyForkEdgesAreDashed() {
        XCTAssertEqual(WorkGraphEdge(id: "f", requestId: nil, from: "a", to: "b", label: nil, state: "steered", fork: WorkGraphForkSeat(forkId: nil)).baseDash, [6, 4], "steeredの分身も同じ破線")
        XCTAssertEqual(edge("a", "b").baseDash, [])
    }

    /// 札を測る文の欄と描く文の欄は同じ幅（以前は描く欄が3pt広く、最大幅の札では折り返しが測った高さとずれ得た）。
    @MainActor
    func testChipTextColumnIsTheSameWhenMeasuredAndDrawn() {
        for label in ["比較表を更新", "分身：" + String(repeating: "会話一覧の位置が飛ばないこと", count: 5), "分身：iPhone and Mac screenshots of the work graph chip wrapping at the edge"] {
            let size = WorkGraphView.chipSize(label)
            let column = WorkGraphView.textColumn(size.width)
            let height = ceil(WorkGraphView.labelText(label).boundingRect(with: CGSize(width: column, height: .greatestFiniteMagnitude),
                                                                          options: .usesLineFragmentOrigin, context: nil).height)
            XCTAssertEqual(height + 10, size.height, "\(label): 描く欄で折り返した高さが測った高さと同じ")
            XCTAssertLessThanOrEqual(size.width, WorkGraphView.labelMaxWidth)
        }
    }

    // MARK: Chips (behavior-spec.md「Edges」: decided once per edge at the latch frame)

    private let chipSize: (String) -> CGSize = { _ in CGSize(width: 100, height: 26) }

    /// 図の外（y=2000以下）に置いた直線。メンバーの四角に当たらず、札どうしだけを確かめられる。
    private func straight(_ id: String, x: CGFloat = 0, y: CGFloat = 2000, span: CGFloat = 1000) -> WorkGraphModel.EdgePath {
        WorkGraphModel.EdgePath(id: id) { t in CGPoint(x: x + span * t, y: y) }
    }

    /// 5本の短い札（中心 x = 100, 300, 500, 700, 900。aだけ線が長い）。先に置かれ、同じ高さの長い線の85個のspotをすべてふさぐ
    /// （札の間の隙間は札の幅より狭い）。線の上の隙間（x = 200, 400）は札に覆われないので、押せる。
    private let blockerIds = ["a0", "a1", "a", "a2", "a3"]
    private func blockerPaths(y: CGFloat) -> [WorkGraphModel.EdgePath] {
        [straight("a0", x: 80, y: y, span: 40), straight("a1", x: 280, y: y, span: 40), straight("a", x: 300, y: y, span: 400),
         straight("a2", x: 680, y: y, span: 40), straight("a3", x: 880, y: y, span: 40)]
    }

    /// 札の試験の描画範囲D：図の外に置いた直線（x ≤ 1000、y ≤ 4000）がすべて収まる広さ（滑らせない）。
    private let bigArea = CGSize(width: 2100, height: 5100)

    private func entering(_ nodes: [WorkGraphNode], _ edges: [WorkGraphEdge], reduceMotion: Bool = false, size: CGSize? = nil) -> WorkGraphModel {
        let model = WorkGraphModel()
        model.reduceMotion = reduceMotion
        model.step(now: 0, size: size ?? bigArea, insets: EdgeInsets())
        model.apply(WorkGraphSnapshot(epoch: "e", version: 1, degraded: [], nodes: nodes, edges: edges), at: 0)
        return model
    }

    /// 札が`t = 0.5`の中心（従来の既定の置き場所）にあるか。
    private func isCentered(_ model: WorkGraphModel, _ id: String) -> Bool {
        model.lines[id]?.chip?.t == 0.5 && model.lines[id]?.chip?.side == .zero
    }

    private func drawn(_ model: WorkGraphModel) -> [WorkGraphModel.PlacedChip] { model.chips.blocked + model.chips.unblocked + model.chips.above }

    /// labelがあり両端の入場（700ms、動きを減らす設定で200ms）が終わった最初のコマで決める。退場中の端は終わった扱い。
    func testChipLatchWaitsForLabelAndBothEndpointsLanding() {
        let model = entering([node("a"), node("b")], [edge("a", "b")])
        model.layoutChips([straight("a>b")], size: chipSize, hover: nil, now: 0.69)
        XCTAssertNil(model.lines["a>b"]?.chip, "入場中の位置では決めない")
        model.layoutChips([straight("a>b")], size: chipSize, hover: nil, now: 0.7)
        XCTAssertEqual(model.lines["a>b"]?.chip?.appearAt, 0.7)

        let reduced = entering([node("a"), node("b")], [edge("a", "b")], reduceMotion: true)
        reduced.layoutChips([straight("a>b")], size: chipSize, hover: nil, now: 0.19)
        XCTAssertNil(reduced.lines["a>b"]?.chip)
        reduced.layoutChips([straight("a>b")], size: chipSize, hover: nil, now: 0.2)
        XCTAssertEqual(reduced.lines["a>b"]?.chip?.appearAt, 0.2, "動きを減らす設定は200ms")

        // bは0.6に入って0.65に退場を始める。bの入場（1.3まで）を待たずに、aが着いた0.7で決める。
        let leaving = entering([node("a")], [])
        leaving.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.memberEnter(node("b")), .edgeStart(edge("a", "b"))]), at: 0.6)
        leaving.apply(WorkGraphBatch(epoch: "e", version: 3, degraded: [], changes: [.memberLeave("b")]), at: 0.65)
        leaving.layoutChips([straight("a>b")], size: chipSize, hover: nil, now: 0.7)
        XCTAssertEqual(leaving.lines["a>b"]?.chip?.appearAt, 0.7, "退場中の端は入場を終えた扱い")

        // labelがnullの間は決めない。edge-updateで要約が届いたコマで決める。
        let pending = entering([node("a"), node("b")], [edge("a", "b", label: nil)])
        pending.layoutChips([straight("a>b")], size: chipSize, hover: nil, now: 5)
        XCTAssertNil(pending.lines["a>b"]?.chip)
        XCTAssertTrue(drawn(pending).isEmpty)
        pending.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeUpdate(edge("a", "b"))]), at: 6)
        pending.layoutChips([straight("a>b")], size: chipSize, hover: nil, now: 6)
        XCTAssertEqual(pending.lines["a>b"]?.chip?.appearAt, 6)
    }

    /// 札は混んだ図（開いた依頼が10本超）でも短い線（120pt未満）でも、latch frameから辺が終わるまで出し続ける。3秒で消えない。
    func testCrowdedAndShortPathChipsStayVisibleForTheWholeEdge() {
        let ids = (0..<11).map { "e\($0)" }
        let crowded = entering([], ids.map { edge("x", "y", id: $0) })
        let paths = ids.enumerated().map { straight($1, y: 2000 + CGFloat($0) * 100) }
        for now in [1.0, 1.3, 4.5, 4.9, 12, 60] {
            crowded.layoutChips(paths, size: chipSize, hover: nil, now: now)
            XCTAssertEqual(crowded.chips.unblocked.count, 11, "\(now)")
            if now >= 1.3 { XCTAssertTrue(crowded.chips.unblocked.allSatisfy { $0.opacity == 1 }, "\(now)") }
        }

        let short = entering([], [edge("x", "y", id: "short")])
        let path = straight("short", span: 80)
        for now in [1.0, 1.3, 4.5, 12, 60] {
            short.layoutChips([path], size: chipSize, hover: nil, now: now)
            XCTAssertEqual(short.chips.unblocked.map(\.id), ["short"], "\(now)")
        }
        XCTAssertEqual(short.chips.unblocked.first?.opacity, 1)
        // 辺が終わるまで。終われば線と一緒に300msで消える。
        short.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeEnd("short")]), at: 61)
        short.layoutChips([path], size: chipSize, hover: nil, now: 61.31)
        XCTAssertTrue(drawn(short).isEmpty)
    }

    /// 空きが無い札は描かずに待つ。待つ時間に上限は無く、空いたコマで一度だけ現れる。
    func testChipWithoutASlotWaitsUndrawnWithoutExpiring() throws {
        let model = entering([], (blockerIds + ["b"]).map { edge("x", "y", id: $0) })
        // 先に置かれる5枚が、bの置き場所（85個）をすべてふさぐ。
        let a = blockerPaths(y: 2000), b = straight("b")
        for now in stride(from: 1.0, through: 60.0, by: 1.0) {
            model.layoutChips(a + [b], size: chipSize, hover: nil, now: now)
            XCTAssertFalse(drawn(model).contains { $0.id == "b" }, "\(now)")
        }
        model.layoutChips([b], size: chipSize, hover: nil, now: 61)
        XCTAssertEqual(model.lines["b"]?.chip?.appearAt, 61)
        XCTAssertEqual(model.chips.unblocked.first?.opacity, 0, "空いたコマから200msで現れる")
        model.layoutChips([b], size: chipSize, hover: nil, now: 61.1)
        XCTAssertEqual(try XCTUnwrap(model.chips.unblocked.first?.opacity), 0.5, accuracy: 1e-6)
    }

    /// 札は辺が終わるまで残る。文が変わっても決め直さず、折り返しだけ変わる。labelがnullへ戻れば300msで消える。
    func testChipStaysRewrapsAndFadesWhenTheLabelGoesNull() throws {
        let model = entering([], [edge("x", "y", id: "s")])
        let path = straight("s")
        var sizes: [String] = []
        let measure: (String) -> CGSize = { sizes.append($0); return CGSize(width: 100, height: 26) }
        model.layoutChips([path], size: measure, hover: nil, now: 1)
        XCTAssertEqual(model.chips.unblocked.first?.opacity, 0, "最初は200msで現れる")
        model.layoutChips([path], size: measure, hover: nil, now: 1.1)
        XCTAssertEqual(try XCTUnwrap(model.chips.unblocked.first?.opacity), 0.5, accuracy: 1e-6)
        model.layoutChips([straight("s", span: 40)], size: measure, hover: nil, now: 100)
        XCTAssertEqual(model.chips.unblocked.first?.opacity, 1, "後で短くなっても、100秒たっても消えない")
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeUpdate(edge("x", "y", id: "s", label: "新しい要約"))]), at: 101)
        model.layoutChips([path], size: measure, hover: nil, now: 101)
        XCTAssertEqual(model.chips.unblocked.first?.text, "新しい要約")
        XCTAssertEqual(sizes.last, "新しい要約", "新しい文で測り直す")
        XCTAssertEqual(model.chips.unblocked.first?.opacity, 1, "文が変わっても消えない")
        model.apply(WorkGraphBatch(epoch: "e", version: 3, degraded: [], changes: [.edgeUpdate(edge("x", "y", id: "s", label: nil))]), at: 102)
        model.layoutChips([path], size: measure, hover: nil, now: 102)
        model.layoutChips([path], size: measure, hover: nil, now: 102.15)
        XCTAssertEqual(model.chips.unblocked.first?.text, "新しい要約", "消え際は最後の文")
        XCTAssertEqual(try XCTUnwrap(model.chips.unblocked.first?.opacity), 0.5, accuracy: 1e-6)
        model.layoutChips([path], size: measure, hover: nil, now: 102.31)
        XCTAssertTrue(drawn(model).isEmpty)
        // 辺の終わりは線と一緒に300msで消える。
        let ending = entering([], [edge("x", "y", id: "s")])
        ending.layoutChips([path], size: chipSize, hover: nil, now: 1)
        ending.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeEnd("s")]), at: 5)
        ending.layoutChips([path], size: chipSize, hover: nil, now: 5.15)
        XCTAssertEqual(try XCTUnwrap(ending.chips.unblocked.first?.opacity), 0.5, accuracy: 1e-6)
    }

    /// 今のtが空いていれば動かさず、ふさがれた時だけ最初の空きtへ移る。空きが戻っても元のtへ跳ね戻らない。
    func testChipKeepsItsSlotWhileFreeAndMovesWhenTaken() throws {
        let model = entering([], [edge("x", "y", id: "a"), edge("x", "y", id: "b")])
        let b = straight("b")
        model.layoutChips([straight("a", y: 3000), b], size: chipSize, hover: nil, now: 1)
        XCTAssertEqual(model.lines["b"]?.chip?.t, 0.5)
        // 先に置くaがbの0.5へ来る。0.5の上・下・右と0.45も札の幅（100pt+4pt×2）に重なるので、最初の空きは0.4の左。
        model.layoutChips([straight("a"), b], size: chipSize, hover: nil, now: 2)
        XCTAssertEqual(model.lines["a"]?.chip?.t, 0.5)
        XCTAssertEqual(try XCTUnwrap(model.lines["b"]?.chip?.t), 0.4, accuracy: 1e-9)
        XCTAssertEqual(model.lines["b"]?.chip?.side, CGVector(dx: -1, dy: 0))
        XCTAssertEqual(model.chips.unblocked.count, 2)
        model.layoutChips([straight("a", y: 3000), b], size: chipSize, hover: nil, now: 3)
        XCTAssertEqual(try XCTUnwrap(model.lines["b"]?.chip?.t), 0.4, accuracy: 1e-9, "空いている間は動かない")
        XCTAssertEqual(model.lines["b"]?.chip?.side, CGVector(dx: -1, dy: 0))
    }

    // MARK: On screen（期待値はlayout-sim.mjsの`chipAt`/`intoArea`/`placeChips`の自己検査に対応。札の四角だけAppleの`chipFrame`（尖りを含む）に置き換える）

    /// 描画範囲D = (24, 24, 300, 500)になる大きさ（四方24ptの内側）。
    private let screenSize = CGSize(width: 348, height: 548)
    private let screenD = CGRect(x: 24, y: 24, width: 300, height: 500)

    private func line(_ id: String, from a: CGPoint, to b: CGPoint) -> WorkGraphModel.EdgePath {
        WorkGraphModel.EdgePath(id: id) { t in CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t) }
    }

    /// 画面の左端に沿う線：t = 0.5の中心の札は右へ滑って縁がDの左端に着き、縦はそのまま。
    func testEdgeHuggingTheLeftEdgeSlidesTheCenteredChipRightAndKeepsY() throws {
        let d = CGRect(x: 0, y: 0, width: 300, height: 500), point = CGPoint(x: 10, y: 250)
        let frame = WorkGraphModel.chipFrame(at: point, size: CGSize(width: 100, height: 26), within: d)
        XCTAssertEqual(frame.area.insetBy(dx: -4, dy: -4).minX, 0)
        XCTAssertEqual(frame.tag.minY, 250 - 26 - 7, "縦は動かない")
        // モデルの経路でも同じ（D = screenD）。
        let model = entering([], [edge("x", "y", id: "e")], size: screenSize)
        model.layoutChips([line("e", from: CGPoint(x: 34, y: 124), to: CGPoint(x: 34, y: 424))], size: chipSize, hover: nil, now: 1)
        let chip = try XCTUnwrap(model.chips.unblocked.first)
        XCTAssertTrue(isCentered(model, "e"), "最初の空きspotは中心のまま")
        XCTAssertEqual(chip.area.insetBy(dx: -4, dy: -4).minX, screenD.minX, accuracy: 1e-9)
        XCTAssertEqual(chip.tag.minY, 274 - 26 - 7, accuracy: 1e-9)
    }

    /// 滑らせるのは外へ出る時だけ。収まっていれば動かさず、1pt出れば1pt戻す。
    func testChipSlidesOnlyWhenItsGrownBoxLeavesTheArea() {
        let d = CGRect(x: 0, y: 0, width: 300, height: 500), size = CGSize(width: 100, height: 26)
        for side in WorkGraphModel.chipSides {
            let point = CGPoint(x: 150, y: 250)
            XCTAssertEqual(WorkGraphModel.chipFrame(at: point, size: size, side: side, within: d).area,
                           WorkGraphModel.chipFrame(at: point, size: size, side: side).area, "\(side)は収まっているので動かない")
        }
        // 札（中心）の左端は 点.x − 50、4pt広げて点.x − 54。点.x = 53なら1pt出る。
        let out = WorkGraphModel.chipFrame(at: CGPoint(x: 53, y: 250), size: size, within: d), raw = WorkGraphModel.chipFrame(at: CGPoint(x: 53, y: 250), size: size)
        XCTAssertEqual(out.tag.minX - raw.tag.minX, 1, accuracy: 1e-9)
        XCTAssertEqual(out.tag.minY, raw.tag.minY)
        // 上端・下端・右端も縦横を別々に滑らせる。
        let corner = WorkGraphModel.chipFrame(at: CGPoint(x: 298, y: 495), size: size, side: CGVector(dx: 1, dy: 1), within: d).area.insetBy(dx: -4, dy: -4)
        XCTAssertEqual(corner.maxX, 300, accuracy: 1e-9)
        XCTAssertEqual(corner.maxY, 500, accuracy: 1e-9)
        XCTAssertTrue(WorkGraphModel.onScreen(corner, d))
    }

    /// 札の最大幅は180ptとDの幅 − 8ptの小さい方。
    func testChipMaxWidthFollowsTheDrawableRect() {
        XCTAssertEqual(WorkGraphView.chipMaxWidth(in: CGRect(x: 0, y: 0, width: 327, height: 600)), 180, "iPhone SE")
        XCTAssertEqual(WorkGraphView.chipMaxWidth(in: CGRect(x: 0, y: 0, width: 150, height: 600)), 142)
        let long = String(repeating: "とても長い依頼の文章", count: 8)
        XCTAssertLessThanOrEqual(WorkGraphView.chipSize(long, maxWidth: 142).width, 142)
        XCTAssertGreaterThan(WorkGraphView.chipSize(long, maxWidth: 142).height, WorkGraphView.chipSize(long).height, "狭ければ行が増えて高くなる")
        XCTAssertGreaterThan(WorkGraphView.chipSize(long).width, 170)
        XCTAssertLessThanOrEqual(WorkGraphView.chipSize(long).width, 180)
    }

    /// 滑らせた中心の札の尖りは、線の点を指したまま根元を縁に沿ってずらし、丸みの内側に収まる。
    func testTailStillPointsAtThePathPointAfterASlide() {
        let d = CGRect(x: 0, y: 0, width: 300, height: 500), size = CGSize(width: 100, height: 26)
        for x in [10, 150, 290] as [CGFloat] {
            let point = CGPoint(x: x, y: 250), f = WorkGraphModel.chipFrame(at: point, size: size, within: d)
            let base = WorkGraphModel.tailBase(point, f.tag)
            XCTAssertGreaterThanOrEqual(base, f.tag.minX + 14)
            XCTAssertLessThanOrEqual(base, f.tag.maxX - 14)
            XCTAssertGreaterThan(point.y, f.tag.maxY, "札は点の上にあり尖りがある")
            XCTAssertTrue(f.area.contains(CGPoint(x: point.x, y: point.y - 0.5)), "尖りの先（線の点）は札の範囲の中")
            XCTAssertTrue(f.area.contains(CGPoint(x: base, y: f.tag.maxY + 0.5)), "根元は札の下端")
            XCTAssertTrue(WorkGraphModel.onScreen(f.area.insetBy(dx: -4, dy: -4), d))
        }
        let left = WorkGraphModel.chipFrame(at: CGPoint(x: 10, y: 250), size: size, within: d)
        XCTAssertEqual(WorkGraphModel.tailBase(CGPoint(x: 10, y: 250), left.tag), left.tag.minX + 14, "点が札の外へ出たので根元は縁の内側で止まる")
        XCTAssertEqual(WorkGraphModel.tailBase(CGPoint(x: 150, y: 250), WorkGraphModel.chipFrame(at: CGPoint(x: 150, y: 250), size: size).tag), 150, "滑らない札は点の真上")
    }

    private let tall: (String) -> CGSize = { _ in CGSize(width: 120, height: 600) }

    /// Oversize chip：空きspotを持たない。待つ札は描かれず、描いていた札が折り返しで高くなれば、上端をDの上端に当てたまま同じ列でblockedになる。
    func testOversizeChipHasNoFreeSlotAndStaysBlockedAtTheTopOfTheArea() throws {
        let path = line("o", from: CGPoint(x: 100, y: 100), to: CGPoint(x: 200, y: 400))
        let waiting = entering([], [edge("x", "y", id: "o")], size: screenSize)
        waiting.layoutChips([path], size: tall, hover: nil, now: 1)
        XCTAssertNil(waiting.lines["o"]?.chip?.t, "置き場所を取らず待つ")
        XCTAssertTrue(drawn(waiting).isEmpty)

        let model = entering([], [edge("x", "y", id: "o")], size: screenSize)
        model.layoutChips([path], size: chipSize, hover: nil, now: 1)
        XCTAssertEqual(model.chips.unblocked.map(\.id), ["o"])
        model.layoutChips([path], size: tall, hover: nil, now: 2)
        XCTAssertEqual(model.chips.blocked.map(\.id), ["o"], "描いていた札は消えずblockedで残る")
        let chip = try XCTUnwrap(model.chips.blocked.first)
        XCTAssertEqual(chip.area.insetBy(dx: -4, dy: -4).minY, screenD.minY, accuracy: 1e-9, "広げた上端がDの上端")
        XCTAssertEqual(chip.tag.minX, 150 - 60, accuracy: 1e-9, "同じ列")
        XCTAssertEqual(chip.tag.height, 600)
        XCTAssertEqual(chip.content, 0, "blockedの札は送らず全体を描く")
        XCTAssertTrue(drawn(model).count == 1)
    }

    /// Oversize chipの指し見せは高さDの箱で、1行目から開き、最後の行まで送れる。離すと次は1行目から。
    func testOversizePeekIsAreaTallOpensAtTheFirstLineAndScrollsToTheLast() throws {
        let path = line("o", from: CGPoint(x: 100, y: 100), to: CGPoint(x: 200, y: 400))
        let model = entering([], [edge("x", "y", id: "o")], size: screenSize)
        model.layoutChips([path], size: tall, hover: nil, now: 1)
        model.layoutChips([path], size: tall, hover: nil, peek: "o", now: 1.1)
        let peek = try XCTUnwrap(model.chips.above.first)
        XCTAssertEqual(peek.tag.height, screenD.height - 8)
        XCTAssertEqual(peek.area.insetBy(dx: -4, dy: -4).minY, screenD.minY, accuracy: 1e-9)
        XCTAssertEqual(peek.area.insetBy(dx: -4, dy: -4).height, screenD.height, accuracy: 1e-9, "ちょうどDの高さ")
        XCTAssertEqual(peek.tag.minX, 150 - 60, accuracy: 1e-9)
        XCTAssertEqual(peek.content, 600)
        XCTAssertEqual(peek.scroll, 0, "1行目から開く")
        let inside = CGPoint(x: peek.area.midX, y: peek.area.midY)
        XCTAssertEqual(model.hit(at: inside, now: 1.1), .chip("o"))
        XCTAssertTrue(model.scrollPeek(by: 100, at: inside))
        XCTAssertEqual(model.chips.above.first?.scroll, 100)
        XCTAssertTrue(model.scrollPeek(by: 100_000, at: inside))
        XCTAssertEqual(model.chips.above.first?.scroll, 600 - peek.tag.height, "最後の行まで送れて、それ以上は行かない")
        XCTAssertTrue(model.scrollPeek(by: -100_000, at: inside))
        XCTAssertEqual(model.chips.above.first?.scroll, 0)
        XCTAssertFalse(model.scrollPeek(by: 10, at: CGPoint(x: 5, y: 5)), "箱の外では送らない")
        model.scrollPeek(by: 40, at: inside)
        model.layoutChips([path], size: tall, hover: nil, peek: "o", now: 1.2)
        XCTAssertEqual(model.chips.above.first?.scroll, 40, "開いている間は送りを保つ")
        model.layoutChips([path], size: tall, hover: nil, now: 1.3)
        XCTAssertTrue(model.chips.above.isEmpty)
        XCTAssertTrue(model.peekScroll.isEmpty)
        model.layoutChips([path], size: tall, hover: nil, peek: "o", now: 1.4)
        XCTAssertEqual(model.chips.above.first?.scroll, 0, "開き直すと1行目から")
        // Oversizeでない札は送らない。
        let small = entering([], [edge("x", "y", id: "s")], size: screenSize)
        small.layoutChips([line("s", from: CGPoint(x: 100, y: 100), to: CGPoint(x: 200, y: 400))], size: chipSize, hover: "s", now: 1)
        XCTAssertEqual(small.chips.above.first?.content, 0)
        XCTAssertFalse(small.scrollPeek(by: 10, at: CGPoint(x: small.chips.above[0].area.midX, y: small.chips.above[0].area.midY)))
    }

    /// iPhone：箱の中で始めた縦のドラッグで送る。メンバーの範囲で始めた押下はメンバーへ行き、送らない。
    func testDragInsideTheOversizePeekScrollsButAPressOnAMemberDoesNot() throws {
        let taller: (String) -> CGSize = { _ in CGSize(width: 120, height: 900) } // Dの高さ652より高い
        let model = entering([node("a")], [edge("x", "y", id: "o")], size: CGSize(width: 900, height: 700))
        for t in stride(from: 0.0, to: 20.0, by: 1.0 / 30) { model.step(now: t, size: CGSize(width: 900, height: 700), insets: EdgeInsets()) }
        let avatar = model.frames(try XCTUnwrap(model.bodies["a"]), at: 20).avatar, d = model.drawable
        let path = line("o", from: CGPoint(x: avatar.midX + 5, y: d.minY + 100), to: CGPoint(x: avatar.midX + 5, y: d.minY + 300))
        model.layoutChips([path], size: taller, hover: nil, peek: "o", now: 20)
        let peek = try XCTUnwrap(model.chips.above.first)
        XCTAssertTrue(peek.area.contains(CGPoint(x: avatar.midX, y: avatar.midY)))
        let free = CGPoint(x: peek.area.minX + 3, y: d.maxY - 40)
        XCTAssertNil(model.member(at: free, now: 20))
        var drag: WorkGraphPress?
        model.updatePress(&drag, start: free, location: free, time: 20, scrollsPeek: true)
        model.updatePress(&drag, start: free, location: CGPoint(x: free.x, y: free.y - 30), time: 20.1, scrollsPeek: true)
        XCTAssertEqual(model.chips.above.first?.scroll, 30, "指を上へ動かした分だけ文が上へ")
        model.updatePress(&drag, start: free, location: CGPoint(x: free.x, y: free.y - 10), time: 20.2, scrollsPeek: true)
        XCTAssertEqual(model.chips.above.first?.scroll, 10, "戻せば文も戻る")
        XCTAssertTrue(try XCTUnwrap(drag).moved, "10pt以上動けばタップではない（開いた箱は閉じない）")
        // メンバーの上から始めた押下。
        let onMember = CGPoint(x: avatar.midX, y: avatar.midY)
        var press: WorkGraphPress?
        model.updatePress(&press, start: onMember, location: onMember, time: 21, scrollsPeek: true)
        model.updatePress(&press, start: onMember, location: CGPoint(x: onMember.x, y: onMember.y - 50), time: 21.1, scrollsPeek: true)
        XCTAssertEqual(press?.botId, "a")
        XCTAssertEqual(model.chips.above.first?.scroll, 10, "メンバーへ行く押下は送らない")
        XCTAssertEqual(model.hit(at: onMember, now: 21), .member("a"))
    }

    // MARK: Chip spots（期待値は layout-sim.mjs の chipSpots を、札の四角だけAppleの chipFrame（中心は尖りを含む）に置き換えて実行して写した）

    /// 置き場所は85個：17位置を中央に近い順に、位置ごとに 中心・上・下・左・右（layout-sim.mjsの`chipSpots`と同じ並び）。
    func testChipSpotsAreSeventeenPositionsTimesFiveSidesLikeTheReferenceSimulation() {
        let spots = WorkGraphModel.chipSpots
        XCTAssertEqual(spots.count, 85)
        XCTAssertEqual([spots[0].t, spots[1].t, spots[5].t, spots[10].t, spots.last?.t], [0.5, 0.5, 0.45, 0.55, 0.9])
        XCTAssertEqual(spots[1].side, CGVector(dx: 0, dy: -1), "二つ目は上")
        XCTAssertEqual(spots.prefix(5).map(\.side), [CGVector(dx: 0, dy: 0), CGVector(dx: 0, dy: -1), CGVector(dx: 0, dy: 1), CGVector(dx: -1, dy: 0), CGVector(dx: 1, dy: 0)])
        XCTAssertEqual(stride(from: 0, to: 85, by: 5).map { spots[$0].t },
                       [0.5, 0.45, 0.55, 0.4, 0.6, 0.35, 0.65, 0.3, 0.7, 0.25, 0.75, 0.2, 0.8, 0.15, 0.85, 0.1, 0.9])
    }

    /// 側の寄せは`chipBox`と同じ：札の大きさの半分を、画面の向きに点から寄せる（上は札の下端が点）。
    func testChipFrameSideOffsetMatchesTheReferenceSimulation() {
        let point = CGPoint(x: 50, y: 0), size = CGSize(width: 120, height: 22)
        func frame(_ dx: CGFloat, _ dy: CGFloat) -> CGRect { WorkGraphModel.chipFrame(at: point, size: size, side: CGVector(dx: dx, dy: dy)).area }
        // sim: chipBox(a=(0,0), b=(100,0), 0.5, L, [0,-1]) は y1 == chipGap(4)。札は4pt広げた四角。
        XCTAssertEqual(frame(0, -1).insetBy(dx: -4, dy: -4).maxY, 4)
        XCTAssertEqual(frame(0, -1).insetBy(dx: -4, dy: -4).minX, 50 - 120 / 2 - 4)
        XCTAssertEqual(frame(0, 1).minY, 0, "下は上端が点")
        XCTAssertEqual(frame(-1, 0).maxX, 50, "左は右端が点")
        XCTAssertEqual(frame(1, 0).minX, 50, "右は左端が点")
        XCTAssertEqual(frame(-1, 0).midY, 0, "左右は点の高さに中心")
        // 中心は従来どおり、線の上に浮いた札と尖り。
        XCTAssertEqual(WorkGraphModel.chipFrame(at: point, size: size).area, CGRect(x: -10, y: -29, width: 120, height: 29))
    }

    /// 先に置いた札で中心がふさがれた時の行き先。期待値は上のsimの手順（同じ札の大きさ100×26、広げ4pt）。
    /// 生成: `node -e` で layout-sim.mjs の chipSpots を順に試し、札の四角を Apple の chipFrame に替えて最初の空きを求めた。
    func testChipGoesToTheSideTheReferenceSimulationPicksWhenTheCenterIsTaken() throws {
        func place(_ dy: CGFloat) throws -> (t: CGFloat, side: CGVector) {
            let model = entering([], [edge("x", "y", id: "a"), edge("x", "y", id: "b")])
            model.layoutChips([straight("a", x: 0, y: 2000), straight("b", x: 0, y: 2000 + dy)], size: chipSize, hover: nil, now: 1)
            let chip = try XCTUnwrap(model.lines["b"]?.chip)
            return (try XCTUnwrap(chip.t), chip.side)
        }
        // aは(500, 2000)の中心。bは線を dy だけずらした同じ幅の線。
        for (dy, want) in [(CGFloat(-60), (0.5, CGVector(dx: 0, dy: 0))), (-20, (0.4, CGVector(dx: -1, dy: 0))), (0, (0.4, CGVector(dx: -1, dy: 0))),
                           (20, (0.5, CGVector(dx: 0, dy: 1))), (32, (0.5, CGVector(dx: 0, dy: -1))), (50, (0.5, CGVector(dx: 0, dy: 0)))] {
            let got = try place(dy)
            XCTAssertEqual(got.t, want.0, accuracy: 1e-9, "dy=\(dy)")
            XCTAssertEqual(got.side, want.1, "dy=\(dy)")
        }
    }

    /// 同じ線に5本の札：中心 → 左(0.4) → 右(0.6) → 左(0.25) → 右(0.75)（simの順）。
    func testChipsOnOneLineSpreadAlongItLikeTheReferenceSimulation() throws {
        let ids = ["a", "b", "c", "d", "e"]
        let model = entering([], ids.map { edge("x", "y", id: $0) })
        model.layoutChips(ids.map { straight($0) }, size: chipSize, hover: nil, now: 1)
        let got = try ids.map { id -> [CGFloat] in
            let chip = try XCTUnwrap(model.lines[id]?.chip)
            return [try XCTUnwrap(chip.t), chip.side.dx, chip.side.dy]
        }
        XCTAssertEqual(got, [[0.5, 0, 0], [0.4, -1, 0], [0.6, 1, 0], [0.25, -1, 0], [0.75, 1, 0]])
        XCTAssertTrue(model.chips.blocked.isEmpty)
    }

    /// 札は描いている名前にもメンバーの四角にも重ならない（どちらも4pt広げて避ける）。
    func testChipNeverCoversADrawnNameOrAnAvatar() throws {
        let model = settled([node("a")])
        let body = try XCTUnwrap(model.bodies["a"])
        let frames = model.frames(body, at: 10), name = try XCTUnwrap(model.nameText(body, at: 10))
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeStart(edge("x", "y", id: "n"))]), at: 10)
        // 尖りの先をアイコンの下42ptに置くと、0.5の札（高さ26・尖り7）は名前に重なり、アイコンの4pt外には収まる。
        let path = straight("n", x: name.midX - 500, y: frames.avatar.maxY + 42)
        model.layoutChips([path], size: chipSize, hover: nil, now: 10)
        let chip = try XCTUnwrap(model.chips.unblocked.first)
        XCTAssertFalse(isCentered(model, "n"), "0.5の中心は名前にふさがれる")
        XCTAssertFalse(chip.area.insetBy(dx: -4, dy: -4).intersects(name))
        XCTAssertFalse(chip.area.insetBy(dx: -4, dy: -4).intersects(frames.avatar))
        // アイコンの上を通る線でも、アイコンを避けたtへ置く。
        let model2 = settled([node("a")])
        let avatar = model2.frames(try XCTUnwrap(model2.bodies["a"]), at: 10).avatar
        model2.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeStart(edge("x", "y", id: "n"))]), at: 10)
        model2.layoutChips([straight("n", x: avatar.midX - 500, y: avatar.maxY)], size: chipSize, hover: nil, now: 10)
        XCTAssertFalse(isCentered(model2, "n"))
        XCTAssertFalse(try XCTUnwrap(model2.chips.unblocked.first).area.insetBy(dx: -4, dy: -4).intersects(avatar))
    }

    /// 見えていない名前（不透明度0）は障害物ではない。見えた時にふさがれれば、札は最初の空きtへ移る。
    func testAHiddenNameIsNotAnObstacle() throws {
        let model = entering([node("a")], [edge("x", "y", id: "n")], reduceMotion: true)
        let body = try XCTUnwrap(model.bodies["a"])
        XCTAssertNil(model.nameText(body, at: 0), "動きを減らす設定の入場は不透明度0から始まる")
        let frames = model.frames(body, at: 0), name = model.frames(body, at: 0.2).name
        let path = straight("n", x: name.midX - 500, y: frames.avatar.maxY + 42)
        model.layoutChips([path], size: chipSize, hover: nil, now: 0)
        XCTAssertEqual(model.lines["n"]?.chip?.t, 0.5, "隠れた名前の上にも置く")
        model.layoutChips([path], size: chipSize, hover: nil, now: 0.2)
        XCTAssertNotNil(model.nameText(body, at: 0.2))
        XCTAssertFalse(isCentered(model, "n"), "名前が見えたらふさがれて移る")
    }

    /// 名前の判定用に、aの名前（長い）の右下にb、必要なら右上にcを4pt広げた四角が名前に触れるよう置く。
    private func nameCrowd(above: Bool) -> WorkGraphModel {
        let long = WorkGraphNode(botId: "a", name: String(repeating: "あ", count: 16), color: "violet", avatarVersion: "", state: "working", activeSince: nil)
        let model = settled(above ? [long, node("b"), node("c")] : [long, node("b")])
        let s = model.side(for: model.liveCount), x: CGFloat = 450
        model.bodies["a"]?.position = CGPoint(x: x, y: 300)
        model.bodies["b"]?.position = CGPoint(x: x + 90, y: 308 + s)
        if above { model.bodies["c"]?.position = CGPoint(x: x + 90, y: 292 - s) }
        return model
    }

    /// 名前の下が他のメンバーのアイコンに重なるなら、顔の上へ移る。上が空いていれば隠さない。
    func testANameMovesAboveItsAvatarWhenItOverlapsAnotherDiscBelow() throws {
        let model = nameCrowd(above: false)
        let a = try XCTUnwrap(model.bodies["a"]), frames = model.frames(a, at: 10)
        XCTAssertLessThanOrEqual(frames.name.maxY, frames.avatar.minY, "名前は顔の上")
        XCTAssertFalse(model.nameHidden(a, at: 10))
        XCTAssertNotNil(model.nameText(a, at: 10))
        // bの名前は下のまま（下に重なるアイコンが無い）。
        let b = try XCTUnwrap(model.bodies["b"]), bf = model.frames(b, at: 10)
        XCTAssertGreaterThanOrEqual(bf.name.minY, bf.avatar.maxY)
        // aのアイコンの上の名前の位置も、押せる範囲としてaを開く。
        XCTAssertEqual(model.member(at: center(frames.name), now: 10), "a")
    }

    /// 上も重なるなら隠れる。隠れた名前は障害物ではなく、欄（下）の押下はメンバーへ行き、その間だけ見える。
    func testANameWithBothPlacesOverlappingIsHiddenUntilRevealed() throws {
        let model = nameCrowd(above: true)
        let a = try XCTUnwrap(model.bodies["a"]), frames = model.frames(a, at: 10)
        XCTAssertTrue(model.nameHidden(a, at: 10))
        XCTAssertNil(model.nameText(a, at: 10), "隠れた名前は障害物に入らない")
        XCTAssertGreaterThanOrEqual(frames.name.minY, frames.avatar.maxY, "欄は下のまま")
        // 隠れた名前の欄を押しても、メンバーのアイコンと同じくaへ行く。
        let spot = CGPoint(x: frames.avatar.midX, y: frames.avatar.maxY + 8)
        XCTAssertEqual(model.hit(at: spot, now: 10), .member("a"))
        XCTAssertEqual(model.press(at: spot, time: 10).botId, "a")
        // 札は隠れた名前の上にも置く。
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeStart(edge("x", "y", id: "n"))]), at: 10)
        let path = straight("n", x: frames.avatar.midX - 45 - 500, y: frames.avatar.maxY + 42)
        model.layoutChips([path], size: chipSize, hover: nil, now: 10)
        XCTAssertEqual(model.lines["n"]?.chip?.t, 0.5)
        // 指して（Mac: 重ねる、iPhone: 置く）見せている間は名前が出て、札はよける。放せばまた隠れる。
        model.layoutChips([path], size: chipSize, hover: nil, reveal: "a", now: 10.1)
        XCTAssertFalse(model.nameHidden(a, at: 10.1))
        XCTAssertNotNil(model.nameText(a, at: 10.1))
        XCTAssertFalse(isCentered(model, "n"), "見えた名前はふさがれて札が移る")
        model.layoutChips([path], size: chipSize, hover: nil, reveal: "b", now: 10.2)
        XCTAssertTrue(model.nameHidden(a, at: 10.2), "ほかのメンバーを指しても見えない")
        model.layoutChips([path], size: chipSize, hover: nil, now: 10.3)
        XCTAssertTrue(model.nameHidden(a, at: 10.3))
    }

    /// 退場中のメンバーのアイコンも名前も、札の障害物ではない。
    func testALeavingMembersDiscAndNameAreNotChipObstacles() throws {
        for (leaving, expected) in [(false, false), (true, true)] {
            let model = settled([node("b")])
            let frames = model.frames(try XCTUnwrap(model.bodies["b"]), at: 10)
            if leaving { model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.memberLeave("b")]), at: 10) }
            model.apply(WorkGraphBatch(epoch: "e", version: leaving ? 3 : 2, degraded: [], changes: [.edgeStart(edge("x", "y", id: "disc")), .edgeStart(edge("x", "y", id: "name"))]), at: 10)
            let disc = straight("disc", x: frames.avatar.midX - 500, y: frames.avatar.midY)
            let name = straight("name", x: frames.name.midX - 500, y: frames.avatar.maxY + 42)
            model.layoutChips([disc, name], size: chipSize, hover: nil, now: 10)
            XCTAssertEqual(isCentered(model, "disc"), expected, "leaving=\(leaving)の円板")
            XCTAssertEqual(isCentered(model, "name"), expected, "leaving=\(leaving)の名前")
        }
    }

    /// どのspotも空かなければ今のspotのままblocked。blockedは線のすぐ上・メンバーと重ならない札の下に描く層に入り、空けば戻る。
    /// タップの順は メンバー（44pt四方） > 重ならない札 > blockedの札 > 線。
    func testNoFreeSlotMarksTheChipBlockedAndHitOrderFollowsTheLayers() throws {
        let model = entering([], (blockerIds + ["b"]).map { edge("x", "y", id: $0) })
        let b = straight("b", y: 2003)
        model.layoutChips(blockerPaths(y: 3000) + [b], size: chipSize, hover: nil, now: 1)
        XCTAssertEqual(model.lines["b"]?.chip?.t, 0.5)
        model.layoutChips(blockerPaths(y: 2000) + [b], size: chipSize, hover: nil, now: 2)
        XCTAssertEqual(model.chips.unblocked.map(\.id).sorted(), blockerIds.sorted())
        XCTAssertEqual(model.chips.blocked.map(\.id), ["b"])
        XCTAssertEqual(model.lines["b"]?.chip?.t, 0.5, "今のspotのまま")
        XCTAssertEqual(model.lines["b"]?.chip?.side, .zero)
        XCTAssertEqual(model.chips.blocked.first?.opacity, 1, "blockedでも隠さない")
        let chipA = try XCTUnwrap(model.chips.unblocked.first { $0.id == "a" }), chipB = try XCTUnwrap(model.chips.blocked.first)
        XCTAssertEqual(model.hit(at: CGPoint(x: chipA.area.midX, y: chipA.area.midY), now: 2), .chip("a"), "重ならない札がblockedより上")
        XCTAssertEqual(model.hit(at: CGPoint(x: chipB.area.midX, y: chipA.area.maxY + 2), now: 2), .chip("b"))
        XCTAssertEqual(model.hit(at: CGPoint(x: 400, y: 2000), now: 2), .edge("a"))
        XCTAssertNil(model.hit(at: CGPoint(x: 100, y: 1500), now: 2))
        model.layoutChips(blockerPaths(y: 3000) + [b], size: chipSize, hover: nil, now: 3)
        XCTAssertEqual(model.chips.unblocked.map(\.id).sorted(), (blockerIds + ["b"]).sorted(), "空けばblockedを解く")
        XCTAssertTrue(model.chips.blocked.isEmpty)
    }

    /// 先に置いた札はblockedでも後の札の障害物（Webと同じ）。cの中心はaに重ならずbだけに重なるので、bが障害物でなければcは動かない。
    func testANewerChipDoesNotTakeASlotOverlappingAnEarlierBlockedChip() throws {
        let model = entering([], (blockerIds + ["b", "c"]).map { edge("x", "y", id: $0) })
        let b = straight("b", y: 2003)
        model.layoutChips(blockerPaths(y: 3000) + [b, straight("c", y: 4000)], size: chipSize, hover: nil, now: 1)
        model.layoutChips(blockerPaths(y: 2000) + [b, straight("c", y: 2038)], size: chipSize, hover: nil, now: 2)
        XCTAssertEqual(model.chips.blocked.map(\.id), ["b"])
        XCTAssertFalse(isCentered(model, "c"), "cの中心はblockedのbに重なるので動く")
        let bArea = try XCTUnwrap(model.chips.blocked.first).area, cArea = try XCTUnwrap(model.chips.unblocked.first { $0.id == "c" }).area
        XCTAssertFalse(cArea.insetBy(dx: -4, dy: -4).intersects(bArea))
    }

    /// メンバーの範囲で始まった押下は、上に札があってもメンバーへ行く。
    func testAMemberWinsOverAChipDrawnAboveIt() throws {
        let model = settled([node("a")])
        let avatar = model.frames(try XCTUnwrap(model.bodies["a"]), at: 10).avatar
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeStart(edge("x", "y", id: "c"))]), at: 10)
        // 先に遠くへ置き、その後アイコンを通る線になって空きが無くなった札（blocked）。指すと最前面に出る。
        // 線が短い（20pt）ので、どの側も顔に重なる。
        let path = straight("c", x: avatar.midX - 10, y: avatar.midY + 20, span: 20)
        model.layoutChips([straight("c", x: avatar.midX - 10, y: 3000, span: 20)], size: chipSize, hover: nil, now: 10)
        model.layoutChips([path], size: chipSize, hover: nil, now: 14)
        XCTAssertEqual(model.chips.blocked.map(\.id), ["c"])
        model.layoutChips([path], size: chipSize, hover: "c", now: 14.1)
        let chip = try XCTUnwrap(model.chips.above.first)
        XCTAssertTrue(chip.area.contains(CGPoint(x: avatar.midX, y: avatar.midY)))
        XCTAssertEqual(model.hit(at: CGPoint(x: avatar.midX, y: avatar.midY), now: 14.1), .member("a"))
        XCTAssertEqual(model.hit(at: CGPoint(x: chip.area.minX + 2, y: chip.area.minY + 2), now: 14.1), .chip("c"))
    }

    /// 先に置かれる5枚（`blockerPaths`）が、bの置き場所をすべてふさぐ（bは描かれず待つ）。札に覆われない所（bの線の x = 200、aの線の x = 400）を押す。
    private func waitingChipModel() -> (model: WorkGraphModel, all: [WorkGraphModel.EdgePath], b: WorkGraphModel.EdgePath, onB: CGPoint, onA: CGPoint) {
        let model = entering([], (blockerIds + ["b"]).map { edge("x", "y", id: $0) })
        let b = straight("b"), all = blockerPaths(y: 2000) + [b]
        model.layoutChips(all, size: chipSize, hover: nil, now: 1)
        return (model, all, b, CGPoint(x: 200, y: 2000), CGPoint(x: 400, y: 2000))
    }

    /// 待っている札は、線をタップすると`t = 0.5`で最前面に出る（iPhone/iPad）。次の別のタップで待つ状態へ戻る。
    func testTappingTheLineOfAWaitingChipRevealsItAtHalfOnTopUntilTheNextTap() throws {
        let (model, all, b, onB, _) = waitingChipModel()
        XCTAssertNil(model.lines["b"]?.chip?.t, "待っている")
        XCTAssertEqual(model.hit(at: onB, now: 1), .edge("b"))
        model.tap(at: onB, now: 1)
        XCTAssertEqual(model.tappedEdge, "b")
        model.layoutChips(all, size: chipSize, hover: nil, peek: model.tappedEdge, now: 1.1)
        let shown = try XCTUnwrap(model.chips.above.first)
        XCTAssertEqual(shown.id, "b")
        XCTAssertEqual(shown.opacity, 1)
        XCTAssertEqual(shown.anchor, b.point(0.5), "t = 0.5")
        XCTAssertNil(model.lines["b"]?.chip?.t, "置き場所は取らない")
        // 次のフレームも出続ける。
        model.layoutChips(all, size: chipSize, hover: nil, peek: model.tappedEdge, now: 5)
        XCTAssertEqual(model.chips.above.map(\.id), ["b"])
        // 空いた所のタップで待つ状態へ戻る。
        model.tap(at: CGPoint(x: 100, y: 1500), now: 5)
        XCTAssertNil(model.tappedEdge)
        model.layoutChips(all, size: chipSize, hover: nil, peek: model.tappedEdge, now: 5.1)
        XCTAssertFalse(drawn(model).contains { $0.id == "b" })
        XCTAssertNil(model.lines["b"]?.chip?.t)
    }

    /// 別の線のタップで、見せる札はその辺へ移る。見せている札そのもののタップは動かさない。
    func testTappingAnotherLineMovesTheReveal() throws {
        let (model, all, b, onB, onA) = waitingChipModel()
        model.tap(at: onB, now: 1)
        model.layoutChips(all, size: chipSize, hover: nil, peek: model.tappedEdge, now: 1.1)
        let chip = try XCTUnwrap(model.chips.above.first)
        model.tap(at: CGPoint(x: chip.area.midX, y: chip.area.midY), now: 1.2)
        XCTAssertEqual(model.tappedEdge, "b", "見せている札を押しても消えない")
        model.tap(at: onA, now: 1.3)
        XCTAssertEqual(model.tappedEdge, "a")
        model.layoutChips(all, size: chipSize, hover: nil, peek: model.tappedEdge, now: 1.4)
        XCTAssertFalse(drawn(model).contains { $0.id == "b" }, "bは待つ状態へ戻る")
    }

    /// メンバーのタップは線に奪われず、見せている札を消す。
    func testANodeTapIsNotStolenByTheLineAndClearsTheReveal() throws {
        let model = settled([node("a")])
        let avatar = model.frames(try XCTUnwrap(model.bodies["a"]), at: 10).avatar
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeStart(edge("x", "y", id: "c"))]), at: 10)
        let through = straight("c", x: avatar.midX - 50, y: avatar.midY, span: 100)
        model.layoutChips([through], size: chipSize, hover: nil, now: 10)
        let center = center(avatar)
        XCTAssertEqual(model.hit(at: center, now: 10), .member("a"), "線の上でもメンバーが先")
        model.tap(at: through.point(1), now: 10) // 札は顔の左に置かれるので、右の端は覆われない。
        XCTAssertEqual(model.tappedEdge, "c")
        model.tap(at: center, now: 10)
        XCTAssertNil(model.tappedEdge)
    }

    /// 終わった辺の線は押せず、札も見せない。
    func testAClosedEdgeIsNotRevealed() throws {
        let (model, all, b, onB, _) = waitingChipModel()
        model.apply(WorkGraphBatch(epoch: "e", version: 2, degraded: [], changes: [.edgeEnd("b")]), at: 2)
        model.layoutChips(all, size: chipSize, hover: nil, now: 2.1)
        XCTAssertNil(model.hit(at: onB, now: 2.1))
        model.tap(at: onB, now: 2.1)
        XCTAssertNil(model.tappedEdge)
        model.layoutChips(all, size: chipSize, hover: nil, peek: "b", now: 2.2)
        XCTAssertFalse(drawn(model).contains { $0.id == "b" })
    }

    /// Mac: 線の上のポインタ（hit = .edge）が、待っている札を見せる。離れると戻る。
    func testHoveringTheLineOfAWaitingChipRevealsItOnMac() throws {
        let (model, all, b, onB, _) = waitingChipModel()
        guard case .edge(let id)? = model.hit(at: onB, now: 1) else { return XCTFail("線を指している") }
        model.layoutChips(all, size: chipSize, hover: id, peek: id, now: 1.1)
        let chip = try XCTUnwrap(model.chips.above.first)
        XCTAssertEqual(chip.id, "b")
        XCTAssertEqual(model.hit(at: CGPoint(x: chip.area.midX, y: chip.area.midY), now: 1.1), .chip("b"), "札の上でもhoverは続く")
        model.layoutChips(all, size: chipSize, hover: nil, peek: nil, now: 1.2)
        XCTAssertFalse(drawn(model).contains { $0.id == "b" })
    }

    /// 長押し（500ms以上）は会話を開かない。メンバーの上の押下は札を出さない（指した相手がメンバーなので）。
    func testLongPressOnAMemberNeverOpensAndRevealsNoChip() throws {
        let model = settled([node("a"), node("b")], [edge("a", "b")])
        let point = center(model.frames(try XCTUnwrap(model.bodies["a"]), at: 10).avatar)
        let press = model.press(at: point, time: 10)
        XCTAssertEqual(model.hit(at: point, now: 10.45), .member("a"))
        XCTAssertEqual(press.release(at: point, time: 10.45), "a", "400〜500msはまだタップ")
        XCTAssertNil(press.release(at: point, time: 10.5), "500msからは長押し")
        XCTAssertNil(press.release(at: point, time: 12))
    }

    func testDecodesContractChangesAndHelpers() throws {
        let json = #"{"epoch":"e","version":2,"degraded":[],"changes":[{"type":"member-enter","node":{"botId":"a","name":"A","color":"rose","avatarVersion":"","state":"working","activeSince":"2026-11-08T11:00:00.000Z"}},{"type":"edge-end","edgeId":"x"},{"type":"member-leave","botId":"b"},{"type":"future-kind"}]}"#
        let batch = try JSONDecoder().decode(WorkGraphBatch.self, from: Data(json.utf8))
        XCTAssertEqual(batch.changes.count, 4)
        if case .memberEnter(let node) = batch.changes[0] { XCTAssertTrue(node.working) } else { XCTFail() }
        if case .unknown = batch.changes[3] {} else { XCTFail("知らない種類は無視する") }
        XCTAssertEqual(WorkGraphModel.fnv1a("a"), 0xe40c292c)
        XCTAssertEqual(WorkGraphModel.bezier(0, 0.2, 0.8, 0.2, 1), 0, accuracy: 0.001)
        XCTAssertEqual(WorkGraphModel.bezier(1, 0.2, 0.8, 0.2, 1), 1, accuracy: 0.001)
        XCTAssertEqual(WorkGraphModel.blink(now: 0.4, activeSince: 0), 0.25 + 0.65, accuracy: 0.001, "1.6秒周期の1/4で最大")
    }
}

private final class WorkGraphProtocol: URLProtocol {
    nonisolated(unsafe) static var responses: [(Int, String, String)] = []
    nonisolated(unsafe) static var requests = 0
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "work-graph.test.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        Self.requests += 1
        let (status, type, body) = Self.responses.count > 1 ? Self.responses.removeFirst() : Self.responses[0]
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": type])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

final class CloneCountTests: XCTestCase {
    func testOnlyActiveClonesAreCounted() {
        XCTAssertNil(CloneCount.total(nil))
        XCTAssertNil(CloneCount.total(0))
        XCTAssertEqual(CloneCount.total(1), 2)
    }

    func testMemberAndNodeReadTheCount() throws {
        let bot = #"{"id":"b","name":"n","displayName":"n","harness":"claude","model":"","reasoningEffort":"","fastMode":false,"color":"rose","profileText":"","personality":"","speechStyle":"","position":"","role":"","online":true,"activeCloneCount":2}"#
        XCTAssertEqual(try JSONDecoder().decode(Bot.self, from: Data(bot.utf8)).activeCloneCount, 2)
        let node = #"{"botId":"b","name":"n","color":"rose","state":"working","activeCloneCount":1}"#
        XCTAssertEqual(try JSONDecoder().decode(WorkGraphNode.self, from: Data(node.utf8)).activeCloneCount, 1)
    }

    @MainActor
    func testNameAtTheCanvasEdgeStaysInside() {
        let canvas = CGRect(x: 0, y: 0, width: 600, height: 400)
        for x in [CGFloat(0), 536] {
            let avatar = CGRect(x: x, y: 100, width: 64, height: 64)
            let frame = WorkGraphModel.placeName(avatar: avatar, name: "ラプラスラプラス", width: 140, height: 20, others: [], within: canvas).frame
            let text = min(frame.width, ceil(NSAttributedString(string: "ラプラスラプラス", attributes: [.font: UIFont.systemFont(ofSize: BellTheme.listNameFontSize, weight: .semibold)]).size().width))
            XCTAssertGreaterThanOrEqual(frame.midX - text / 2, canvas.minX)
            XCTAssertLessThanOrEqual(frame.midX + text / 2, canvas.maxX)
        }
    }
}
