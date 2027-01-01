import SwiftUI

/// 相関図。1つのTimelineViewが1つのCanvasを毎フレーム描く（docs/architecture/modules/work-graph/behavior-spec.md）。
struct WorkGraphView: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var model = WorkGraphModel()
    @State private var hover: CGPoint?
    /// 押下の記録。ジェスチャのコールバックから読み書きするので@State（@GestureStateはコールバック内で読まない）。
    @State private var press: WorkGraphPress?
    /// 押している間だけtrue。取消でも終了でも自動でfalseへ戻り、それを見て記録を消す。
    @GestureState private var pressing = false
    #if targetEnvironment(macCatalyst)
    @Environment(\.openWindow) private var openWindow
    @State private var mainWindowError: String?
    #endif

    #if targetEnvironment(macCatalyst)
    private static let baseSide: CGFloat = 64
    #else
    private static let baseSide: CGFloat = 56
    #endif

    var body: some View {
        GeometryReader { proxy in
            ZStack {
                BellBackground()
                switch model.connection {
                case .unsupported:
                    notice(String(localized: "このサーバーでは相関図をまだ使えません"))
                case .failed:
                    notice(String(localized: "ログインが必要です。"))
                default:
                    graph(insets: proxy.safeAreaInsets)
                    if model.isEmpty && model.connection == .live { empty.transition(.opacity) }
                }
            }
            .animation(.easeOut(duration: 0.3), value: model.isEmpty)
            .overlay(alignment: .top) { pill.padding(.top, proxy.safeAreaInsets.top + 12) }
            .ignoresSafeArea()
        }
        .task(id: "\(scenePhase == .active)-\(store.serverURL?.absoluteString ?? "")-\(store.api.sessionToken != nil)") {
            // 背景へ回る・窓を閉じる時は接続を閉じ、戻ったら接続してsnapshotとの差分を描く。
            guard scenePhase == .active else { return }
            model.baseSide = Self.baseSide
            model.reduceMotion = reduceMotion
            await model.run(api: store.api)
        }
        .accessibilityIdentifier("work-graph")
    }

    private func graph(insets: EdgeInsets) -> some View {
        // 1秒30回で十分に滑らか。毎表示フレームで描くとMacのCPUを使い続けた（115で実測94%）。
        // 描くものが無い時と、窓が背景に回った時（Macは最小化・隠す）は時計を止める。
        // 動いている間は1秒30回。落ち着いたら1秒2回で、点滅と流れは間のCore Animationの層が同じ位相で滑らかに動かす（behavior-spec.md「Clock and frame rate」）。
        TimelineView(.animation(minimumInterval: model.fast ? 1.0 / 30 : 0.5, paused: model.still || scenePhase == .background)) { timeline in
            let now = timeline.date.timeIntervalSinceReferenceDate
            let layered = overlayEffects
            ZStack {
                Canvas { context, size in
                    MainActor.assumeIsolated {
                        prepare(now: now, size: size, insets: insets)
                        draw(&context, now: now, part: layered ? .below : .all)
                    }
                } symbols: {
                    if !layered { avatars }
                }
                GraphEffects(rings: layered ? rings(now: now) : [], sparks: layered ? sparks(now: now) : [], now: now)
                    .allowsHitTesting(false)
                Canvas { context, size in
                    MainActor.assumeIsolated {
                        if layered {
                            prepare(now: now, size: size, insets: insets)
                            draw(&context, now: now, part: .above)
                        }
                    }
                } symbols: {
                    if layered { avatars }
                }
            }
            .accessibilityElement(children: .contain)
            .accessibilityChildren { accessibilityItems(now: now) }
        }
        // アイコンか名前のタップ（Macは主ボタンのクリック）でそのメンバーの会話を開く。ポインタを重ねるだけでは開かない。
        // iPhone/iPadは指を置いている間（タップ・長押し）、その下の線の札を最前面に出す。長押し（500ms以上）は会話を開かない。
        .simultaneousGesture(DragGesture(minimumDistance: 0)
            .updating($pressing) { _, pressing, _ in pressing = true }
            // 新しい押下かどうかは位置でなく、記録がnilかどうか。時計は描画と同じWorkGraphModel.now（Value.timeはDateで、基準が別）。
            .onChanged { value in
                model.updatePress(&press, start: value.startLocation, location: value.location, time: WorkGraphModel.now, scrollsPeek: Self.dragScrollsPeek)
            }
            .onEnded { value in
                // 取り消された押下ではここへ来ない（記録は下のonChange(of: pressing)が消す）。
                let now = WorkGraphModel.now
                let id = press?.release(at: value.location, time: now)
                if let press, press.isTap(at: value.location, time: now) { model.tap(at: press.start, now: now) }
                press = nil
                if let id { open(id) }
            })
        // 取消でも終了でもpressingがfalseへ戻るので、古い押下が次の押下へ残らない。
        .onChange(of: pressing) { if !pressing { press = nil } }
        #if targetEnvironment(macCatalyst)
        .onContinuousHover { phase in
            if case .active(let point) = phase { hover = point } else { hover = nil }
        }
        .background(PeekScrollCatcher { point, delta in model.scrollPeek(by: delta, at: point) })
        #endif
        // A still clock is paused: these changes each need one redraw (behavior-spec.md「Redraw once」).
        .onChange(of: hover) { model.wake() }
        .onChange(of: press) { model.wake() }
        .onChange(of: reduceMotion) { model.reduceMotion = reduceMotion; model.wake() }
        // 見えなくなる・背景へ回る時、ポインタと押下を残さない。
        .onDisappear { hover = nil; press = nil; model.clearTap() }
        .onChange(of: scenePhase) { hover = nil; press = nil; model.clearTap() }
    }

    // MARK: Drawing

    /// 開いたOversize chipの文は、iPhone/iPadでは箱の中の縦のドラッグで送る。Macはトラックパッド・ホイール（`PeekScrollCatcher`）。
    private static var dragScrollsPeek: Bool {
        #if targetEnvironment(macCatalyst)
        false
        #else
        true
        #endif
    }

    private var side: CGFloat { model.side(for: max(1, model.liveCount)) }

    /// 通知のタップと同じ経路でそのメンバーの会話を開く。iPhone/iPadは戻ると相関図へ帰る。
    /// Macは相関図の窓を残し、本体の窓を前へ出す（閉じていれば開く）。
    private func open(_ botId: String) {
        #if targetEnvironment(macCatalyst)
        store.openConversation(.bot(botId))
        mainWindowError = nil
        MainWindow.bringToFront(open: { openWindow(id: MainWindow.id) }) { error in
            mainWindowError = String(localized: "メインの窓を開けませんでした: \(error.localizedDescription)")
        }
        #else
        store.openConversation(.bot(botId), returningTo: 4)
        #endif
    }

    private func avatar(_ node: WorkGraphNode) -> some View {
        let bot = store.bots.first { $0.id == node.botId }
        return AvatarView(name: node.name, avatar: bot?.avatar ?? "", color: AvatarTone.accent(avatar: bot?.avatar, color: node.color), size: side)
            .frame(width: side, height: side)
    }

    private enum Part { case all, below, above }

    /// 点滅と流れを別の層（GraphEffects）に任せる時（落ち着いて接続中、動きの軽減なし）。
    private var overlayEffects: Bool { !model.fast && model.connection == .live && !reduceMotion }

    private var avatars: some View {
        ForEach(model.order, id: \.self) { id in
            if let body = model.bodies[id] { avatar(body.node).tag(id) }
        }
    }

    /// シミュレーションを進め、札を置く。落ち着いた間は下と上のCanvasが両方呼ぶ（2回目のstepは時間が進まず何もしない。1秒2回なので札の置き直しは二重でよい）。
    private func prepare(now: Double, size: CGSize, insets: EdgeInsets) {
        model.step(now: now, size: size, insets: insets)
        let lines = model.lines.values.sorted { $0.edge.id < $1.edge.id }
        let pointed = pointer.flatMap { model.hit(at: $0, now: now) }
        model.layoutChips(lines.compactMap { line in
            path(line, now: now).map { WorkGraphModel.EdgePath(id: line.edge.id, point: $0.point) }
        }, size: { Self.chipSize($0, maxWidth: Self.chipMaxWidth(in: model.drawable)) }, hover: hoveredEdge(pointed), peek: peekedEdge(pointed), reveal: revealedMember(pointed), now: now)
    }

    private func draw(_ context: inout GraphicsContext, now: Double, part: Part) {
        let live = model.connection == .live
        let overlay = part != .all
        if part != .above {
            for line in model.lines.values.sorted(by: { $0.edge.id < $1.edge.id }) { drawEdge(&context, line, now: now, live: live, flow: !overlay) }
            // 置き場所の無い札（blocked）だけは線のすぐ上、メンバー・名前・ほかの札の下（behavior-spec.md「Edges」）。
            drawChips(&context, model.chips.blocked)
        }
        if part != .below {
            var nodes = context
            // 切断中は最後の図を残し、彩度を落として点滅と流れを止める。
            if !live { nodes.addFilter(.saturation(0.4)) }
            for id in model.order {
                guard let body = model.bodies[id] else { continue }
                drawNode(&nodes, body, now: now, live: live, ring: !overlay)
            }
            drawChips(&context, model.chips.unblocked + model.chips.above)
        }
    }

    /// 指している位置（Macはポインタ、iPhone/iPadは置いた指）。
    private var pointer: CGPoint? {
        #if targetEnvironment(macCatalyst)
        hover
        #else
        press?.location
        #endif
    }

    /// 指している線か札。メンバーの上なら無い。
    private func hoveredEdge(_ hit: WorkGraphModel.Hit?) -> String? {
        switch hit {
        case .chip(let id), .edge(let id): id
        default: nil
        }
    }

    /// 待っている札を見せる辺。Macは線を指している間、iPhone/iPadは線をタップしてから次の別のタップまで。
    private func peekedEdge(_ hit: WorkGraphModel.Hit?) -> String? {
        #if targetEnvironment(macCatalyst)
        hoveredEdge(hit)
        #else
        model.tappedEdge
        #endif
    }

    /// 指しているメンバー。隠れた名前はこのメンバーの分だけ見せる（Mac: 重ねる、iPhone/iPad: 置いている間）。
    private func revealedMember(_ hit: WorkGraphModel.Hit?) -> String? {
        if case .member(let id) = hit { id } else { nil }
    }

    /// 札の出し方と置き場所は`WorkGraphModel.layoutChips`が決める。ここは描くだけ。
    private func drawChips(_ context: inout GraphicsContext, _ chips: [WorkGraphModel.PlacedChip]) {
        guard !chips.isEmpty else { return }
        let icon = context.resolve(Image(systemName: "envelope.fill"))
        for chip in chips where chip.opacity > 0 {
            var faded = context
            faded.opacity = chip.opacity
            drawTag(&faded, tag: chip.tag, point: chip.anchor, wire: WorkGraphColor.wire(tone(model.lines[chip.id]?.edge.from ?? "")),
                    icon: icon, iconSide: BellTheme.listDetailFontSize, text: Self.labelText(chip.text), content: chip.content, scroll: chip.scroll)
        }
    }

    /// 札の最大幅：180ptと、描画範囲Dの幅から8pt引いた幅の小さい方（behavior-spec.md「Label」）。
    static func chipMaxWidth(in drawable: CGRect) -> CGFloat { min(labelMaxWidth, drawable.width - 8) }

    /// 札の大きさ。最大幅（既定180pt）で、文は切らずに折り返し、行の高さ16ptで行数ぶん伸びる（behavior-spec.md、Owner裁定 2026-11-09）。
    /// 行の高さを決めて描くため、CanvasのTextではなく段落指定付きの文字列で測る。
    static func chipSize(_ label: String, maxWidth: CGFloat = labelMaxWidth) -> CGSize {
        // 札は毎コマ測られる。文と幅が同じなら大きさも同じなので、一度だけ測る。
        let key = ChipSizeKey(label: label, maxWidth: maxWidth)
        if let size = chipSizes[key] { return size }
        let iconSide = BellTheme.listDetailFontSize
        let textWidth = textColumn(maxWidth)
        let bounds = labelText(label).boundingRect(with: CGSize(width: textWidth, height: .greatestFiniteMagnitude), options: .usesLineFragmentOrigin, context: nil)
        let size = CGSize(width: min(ceil(bounds.width), textWidth) + iconSide + 22, height: max(ceil(bounds.height), iconSide) + 10)
        // shortcut: the cache is never trimmed; it holds one entry per label and width ever shown, fine for a session's few hundred requests.
        chipSizes[key] = size
        return size
    }

    private struct ChipSizeKey: Hashable { let label: String; let maxWidth: CGFloat }
    private static var chipSizes: [ChipSizeKey: CGSize] = [:]

    /// 札の文の欄の幅（札の幅 − アイコン − 左右の余白22pt）。測る（`chipSize`）のも描く（`drawTag`）のもこの欄。
    static func textColumn(_ tagWidth: CGFloat) -> CGFloat { tagWidth - BellTheme.listDetailFontSize - 22 }

    static let labelMaxWidth: CGFloat = 180
    static let labelLineHeight: CGFloat = 16

    /// 依頼の札の文。行の高さ16ptちょうどで折り返す。
    static func labelText(_ label: String) -> NSAttributedString {
        let paragraph = NSMutableParagraphStyle()
        paragraph.minimumLineHeight = labelLineHeight
        paragraph.maximumLineHeight = labelLineHeight
        return NSAttributedString(string: label, attributes: [
            .font: UIFont.systemFont(ofSize: BellTheme.listDetailFontSize, weight: .medium),
            .foregroundColor: UIColor(BellTheme.ink), .paragraphStyle: paragraph])
    }

    /// 依頼元の色。会話の窓と同じく、アバター画像から取った代表色（画像が無ければ設定の色）。
    private func tone(_ botId: String) -> Color {
        if let bot = store.bots.first(where: { $0.id == botId }) { return AvatarTone.accent(for: bot) }
        return BellTheme.accent(model.bodies[botId]?.node.color ?? "violet")
    }

    /// 依頼の札：白地に依頼元の色の縁と左帯、封筒の印、線へ向かう尖り。影はぼかさず1枚ずらして描く。
    private func drawTag(_ context: inout GraphicsContext, tag: CGRect, point: CGPoint, wire: Color,
                         icon: GraphicsContext.ResolvedImage, iconSide: CGFloat, text: NSAttributedString, content: CGFloat = 0, scroll: CGFloat = 0) {
        // 尖りは線の上に浮いた札（中心）だけ。点に縁を当てた札（上下左右）は札自身が点に接する。
        // 描画範囲Dへ滑らせた札は、根元を札の縁に沿ってずらし（丸みの内側まで）、先は線の点を指したままにする。
        var tail = Path()
        if point.y > tag.maxY {
            let base = WorkGraphModel.tailBase(point, tag)
            tail.move(to: CGPoint(x: base - 5, y: tag.maxY - 0.5))
            tail.addLine(to: CGPoint(x: point.x, y: point.y - 1))
            tail.addLine(to: CGPoint(x: base + 5, y: tag.maxY - 0.5))
            tail.closeSubpath()
        }
        let shape = Path(roundedRect: tag, cornerRadius: 9)
        context.fill(Path(roundedRect: tag.offsetBy(dx: 0, dy: 1.5), cornerRadius: 9), with: .color(BellTheme.ink.opacity(0.08)))
        context.fill(tail, with: .color(wire))
        context.fill(shape, with: .color(.white))
        context.stroke(shape, with: .color(wire.opacity(0.55)), lineWidth: 1)
        var bar = context
        bar.clip(to: shape)
        bar.fill(Path(CGRect(x: tag.minX, y: tag.minY, width: 4, height: tag.height)), with: .color(wire))
        var tinted = icon
        tinted.shading = .color(wire)
        // 高さDを超える札（Oversize chip）は、箱の中で文を`scroll`ぶん上へ送って見せる（箱の縁から3pt内側で切る）。
        var inner = context
        if content > 0 { inner.clip(to: Path(tag.insetBy(dx: 0, dy: 3))) }
        // 封筒は1行目の高さに置く（複数行でも札の真ん中へ流れない）。
        inner.draw(tinted, in: CGRect(x: tag.minX + 9, y: tag.minY + 5 - scroll + max(0, Self.labelLineHeight - iconSide) / 2, width: iconSide, height: iconSide))
        let textRect = CGRect(x: tag.minX + 13 + iconSide, y: tag.minY + 5 - scroll, width: Self.textColumn(tag.width), height: max(tag.height, content) - 10)
        inner.withCGContext { cg in
            UIGraphicsPushContext(cg)
            text.draw(with: textRect, options: .usesLineFragmentOrigin, context: nil)
            UIGraphicsPopContext()
        }
    }

    private func path(_ line: WorkGraphModel.Line, now: Double) -> (path: Path, length: CGFloat, point: (CGFloat) -> CGPoint)? {
        guard let a = model.bodies[line.edge.from], let b = model.bodies[line.edge.to] else { return nil }
        let pa = model.appearance(a, at: now).point, pb = model.appearance(b, at: now).point
        let dx = pb.x - pa.x, dy = pb.y - pa.y
        let distance = hypot(dx, dy)
        guard distance > side else { return nil }
        let ux = dx / distance, uy = dy / distance
        let start = CGPoint(x: pa.x + ux * side / 2, y: pa.y + uy * side / 2)
        let end = CGPoint(x: pb.x - ux * side / 2, y: pb.y - uy * side / 2)
        let length = hypot(end.x - start.x, end.y - start.y)
        let reverse = model.lines.values.contains { $0.edge.from == line.edge.to && $0.edge.to == line.edge.from && $0.endedAt == nil }
        var path = Path()
        path.move(to: start)
        if reverse {
            // 逆向きの依頼もある時は、進む向きの左へ長さの18%ずらした曲線で分ける。
            let control = CGPoint(x: (start.x + end.x) / 2 + uy * length * 0.18, y: (start.y + end.y) / 2 - ux * length * 0.18)
            path.addQuadCurve(to: end, control: control)
            let point: (CGFloat) -> CGPoint = { t in
                CGPoint(x: (1 - t) * (1 - t) * start.x + 2 * (1 - t) * t * control.x + t * t * end.x,
                        y: (1 - t) * (1 - t) * start.y + 2 * (1 - t) * t * control.y + t * t * end.y)
            }
            return (path, length, point)
        }
        path.addLine(to: end)
        let point: (CGFloat) -> CGPoint = { t in CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t) }
        return (path, length, point)
    }

    /// 依頼の線：依頼元のテーマ色を濃くした電線。線の中を明るい筋が依頼元から依頼先へ走る（Owner、点の代わり）。
    private func rings(now: Double) -> [GraphEffects.Ring] {
        model.order.compactMap { id in
            guard let body = model.bodies[id], body.leavingAt == nil, body.node.working else { return nil }
            let look = model.appearance(body, at: now)
            let radius = side * look.scale / 2 + 5
            return GraphEffects.Ring(id: id, rect: CGRect(x: look.point.x - radius, y: look.point.y - radius, width: radius * 2, height: radius * 2),
                                     corner: radius * 0.62, color: UIColor(tone(body.node.botId)), since: body.activeSince)
        }
    }

    private func sparks(now: Double) -> [GraphEffects.Spark] {
        model.lines.values.sorted { $0.edge.id < $1.edge.id }.compactMap { line in
            guard line.endedAt == nil, now - line.startedAt >= 0.35, let geometry = path(line, now: now) else { return nil }
            return GraphEffects.Spark(id: line.edge.id, path: geometry.path, color: UIColor(WorkGraphColor.spark(tone(line.edge.from))),
                                      since: line.startedAt, dimmed: line.edge.steered)
        }
    }

    /// 依頼元のテーマ色を濃くした電線。
    private func drawEdge(_ context: inout GraphicsContext, _ line: WorkGraphModel.Line, now: Double, live: Bool, flow: Bool) {
        guard let geometry = path(line, now: now) else { return }
        let base = tone(line.edge.from)
        let wire = WorkGraphColor.wire(base), spark = WorkGraphColor.spark(base)
        let grow = 1 - pow(1 - min(max((now - line.startedAt) / 0.35, 0), 1), 3)
        let fade = line.endedAt.map { max(0, 1 - (now - $0) / 0.3) } ?? 1
        var layer = context
        layer.opacity = fade * (line.edge.steered ? 0.75 : 1)
        let drawn = geometry.path.trimmedPath(from: 0, to: grow)
        // 外側の淡い被覆と、中の導線。
        // 分身の辺は破線（6pt線・4pt隙間）。丸い端は7ptの被覆の隙間を埋めるので、破線の時は平らな端にする。
        let dash = line.edge.baseDash, cap: CGLineCap = dash.isEmpty ? .round : .butt
        layer.stroke(drawn, with: .color(wire.opacity(0.18)), style: StrokeStyle(lineWidth: 7, lineCap: cap, dash: dash))
        layer.stroke(drawn, with: .color(wire.opacity(0.9)), style: StrokeStyle(lineWidth: 2.5, lineCap: cap, dash: dash))
        guard grow >= 1 else { return }
        // 受け手側の矢じり。
        let tip = geometry.point(1), back = geometry.point(max(0, 1 - 11 / max(geometry.length, 1)))
        let ax = tip.x - back.x, ay = tip.y - back.y, al = max(hypot(ax, ay), 0.001)
        let ux = ax / al, uy = ay / al
        var arrow = Path()
        arrow.move(to: tip)
        arrow.addLine(to: CGPoint(x: tip.x - ux * 11 + uy * 5.5, y: tip.y - uy * 11 - ux * 5.5))
        arrow.addLine(to: CGPoint(x: tip.x - ux * 11 - uy * 5.5, y: tip.y - uy * 11 + ux * 5.5))
        arrow.closeSubpath()
        layer.fill(arrow, with: .color(wire))
        // 電気の流れ：線の内側だけを、明るい筋が90pt/sで依頼元から依頼先へ走る。光は太さの違う2本で描く（ぼかしは使わない）。
        guard flow && live && !reduceMotion && model.anyWorking && line.endedAt == nil else { return }
        let phase = -CGFloat((now - line.startedAt - 0.35) * 90)
        layer.stroke(geometry.path, with: .color(spark.opacity(0.35)),
                     style: StrokeStyle(lineWidth: 5, lineCap: .round, dash: [16, 30], dashPhase: phase))
        layer.stroke(geometry.path, with: .color(spark),
                     style: StrokeStyle(lineWidth: 1.8, lineCap: .round, dash: [16, 30], dashPhase: phase))
    }

    private func drawNode(_ context: inout GraphicsContext, _ body: WorkGraphModel.Body, now: Double, live: Bool, ring drawsRing: Bool) {
        let look = model.appearance(body, at: now)
        let size = side * look.scale
        var layer = context
        layer.opacity = look.opacity
        let accent = tone(body.node.botId)
        if body.node.working && drawsRing {
            let radius = size / 2 + 5
            let ring = Path(roundedRect: CGRect(x: look.point.x - radius, y: look.point.y - radius, width: radius * 2, height: radius * 2),
                            cornerRadius: radius * 0.62)
            let strength = reduceMotion || !live ? 0.8 : WorkGraphModel.blink(now: now, activeSince: body.activeSince)
            // 光は太い淡い線で描く（毎フレームのぼかしは重い）。
            layer.stroke(ring, with: .color(accent.opacity(strength * 0.22)), lineWidth: 9)
            layer.stroke(ring, with: .color(accent.opacity(strength)), lineWidth: 3)
        }
        if let symbol = layer.resolveSymbol(id: body.node.botId) {
            var avatar = layer
            let undimmed = avatar.opacity
            if !body.node.working { avatar.opacity *= 0.55 }
            avatar.translateBy(x: look.point.x, y: look.point.y)
            avatar.scaleBy(x: look.scale, y: look.scale)
            if CloneCount.total(body.node.activeCloneCount) != nil {
                // Two layers at most: a faded copy up and to the right, then a 2pt canvas outline that keeps flat avatars apart.
                var back = avatar
                back.opacity *= 0.7
                back.draw(symbol, at: CGPoint(x: side * 0.14, y: -side * 0.14))
                let outline = CGRect(x: -side / 2 - 1, y: -side / 2 - 1, width: side + 2, height: side + 2)
                avatar.stroke(Path(roundedRect: outline, cornerRadius: side * 0.31 + 1, style: .continuous), with: .color(BellTheme.canvas), lineWidth: 2)
                // Avatars are translucent: without this the back copy shows through the front one.
                var cover = avatar
                cover.opacity = undimmed
                cover.fill(Path(roundedRect: outline.insetBy(dx: 1, dy: 1), cornerRadius: side * 0.31, style: .continuous), with: .color(BellTheme.canvas))
            }
            avatar.draw(symbol, at: .zero)
        }
        let name = layer.resolve(Text(body.node.name).font(.system(size: BellTheme.listNameFontSize, weight: .semibold))
            .foregroundColor(body.node.working ? BellTheme.ink : BellTheme.muted))
        if !model.nameHidden(body, at: now) {
            // 名前の縁取り（3pt幅の線と同じ）：canvas色の同じ文字を8方向へ1.5pt動かして先に描く。線と札が文字を横切らない（behavior-spec.md「Clearance」）。
            let halo = layer.resolve(Text(body.node.name).font(.system(size: BellTheme.listNameFontSize, weight: .semibold)).foregroundColor(BellTheme.canvas))
            // draw(in:) sets text from the rect's left edge; the model places it centred in this slot.
            var frame = model.frames(body, at: now).name
            let text = name.measure(in: frame.size)
            frame = CGRect(x: frame.midX - text.width / 2, y: frame.minY, width: text.width, height: frame.height)
            for k in 0..<8 {
                let angle = Double(k) * .pi / 4
                layer.draw(halo, in: frame.offsetBy(dx: 1.5 * cos(angle), dy: 1.5 * sin(angle)))
            }
            layer.draw(name, in: frame)
        }
        // Three or more: the count sits on the front avatar's bottom-right corner, above the avatar and the name.
        if let total = CloneCount.total(body.node.activeCloneCount), total >= 3 {
            var badge = layer
            if !body.node.working { badge.opacity *= 0.55 }
            badge.translateBy(x: look.point.x + size / 2, y: look.point.y + size / 2)
            badge.scaleBy(x: look.scale, y: look.scale)
            let text = badge.resolve(Text(verbatim: "×\(total)").font(.system(size: 11, weight: .bold)).foregroundColor(.white))
            let box = text.measure(in: CGSize(width: 100, height: 30))
            let capsule = Path(roundedRect: CGRect(x: -box.width / 2 - 6, y: -box.height / 2 - 2, width: box.width + 12, height: box.height + 4),
                               cornerRadius: box.height / 2 + 2)
            badge.fill(capsule, with: .color(BellTheme.violet))
            badge.stroke(capsule, with: .color(BellTheme.canvas), lineWidth: 1.5)
            badge.draw(text, at: .zero)
        }
    }

    // MARK: Overlays

    private var empty: some View {
        ZStack {
            Circle().fill(BellTheme.violet.opacity(0.08)).frame(width: 220, height: 220).blur(radius: 50)
            Text("いま動いているメンバーはいません")
                .font(.system(size: BellTheme.listNameFontSize))
                .foregroundStyle(BellTheme.muted)
        }
        .accessibilityIdentifier("work-graph-empty")
    }

    @ViewBuilder private var pill: some View {
        #if targetEnvironment(macCatalyst)
        if let mainWindowError { pillText(mainWindowError, symbol: "exclamationmark.triangle.fill", tint: BellTheme.danger) }
        #endif
        if model.connection == .reconnecting {
            pillText(String(localized: "再接続中…"), symbol: "arrow.triangle.2.circlepath", tint: BellTheme.muted)
        } else if model.connection == .unreadable {
            pillText(String(localized: "相関図の応答を読めませんでした。再接続しています…"), symbol: "arrow.triangle.2.circlepath", tint: BellTheme.muted)
        } else if model.degraded && model.connection == .live {
            pillText(String(localized: "一部の情報を取得できていません"), symbol: "exclamationmark.circle.fill", tint: BellTheme.warning)
        }
    }

    private func pillText(_ text: String, symbol: String, tint: Color) -> some View {
        Label(text, systemImage: symbol)
            .font(.system(size: BellTheme.listDetailFontSize, weight: .semibold))
            .foregroundStyle(tint)
            .padding(.horizontal, 12).padding(.vertical, 6)
            .background(BellTheme.violetLight, in: RoundedRectangle(cornerRadius: 12))
            .accessibilityIdentifier("work-graph-status")
    }

    private func notice(_ text: String) -> some View {
        Text(text).font(.system(size: BellTheme.listNameFontSize)).foregroundStyle(BellTheme.muted)
            .multilineTextAlignment(.center).padding(24)
            .accessibilityIdentifier("work-graph-unavailable")
    }

    // MARK: Accessibility

    @ViewBuilder private func accessibilityItems(now: Double) -> some View {
        // Canvasと同じ大きさの座標で、各メンバーの要素を描いたアイコンの位置に置く。
        ZStack(alignment: .topLeading) {
            nodeItems(now: now)
        }
        .frame(width: model.size.width, height: model.size.height, alignment: .topLeading)
        ForEach(model.lines.values.filter { $0.endedAt == nil }.map(\.edge.id).sorted(), id: \.self) { id in
            if let edge = model.lines[id]?.edge {
                let from = model.bodies[edge.from]?.node.name ?? edge.from
                let to = model.bodies[edge.to]?.node.name ?? edge.to
                Text(edge.chipText.map { "\(from)から\(to)へ依頼: \($0)" } ?? "\(from)から\(to)へ依頼")
            }
        }
    }

    private func nodeItems(now: Double) -> some View {
        ForEach(model.order, id: \.self) { id in
            if let body = model.bodies[id], body.leavingAt == nil {
                let minutes = max(0, Int((now - body.activeSince) / 60))
                let avatar = model.frames(body, at: now).avatar
                let label = Text(body.node.working ? "\(body.node.name)、作業中、\(minutes)分前から" : "\(body.node.name)、依頼の相手")
                (CloneCount.total(body.node.activeCloneCount).map { label + Text(verbatim: "、×\($0)") } ?? label)
                    .accessibilityAddTraits(.isButton)
                    .accessibilityHint("チャットを開く")
                    .accessibilityAction { open(id) }
                    .frame(width: avatar.width, height: avatar.height)
                    .position(x: avatar.midX, y: avatar.midY)
            }
        }
    }
}

/// 点滅する枠と線の中を走る光を、Core Animationの層で動かす（アプリの更新は1秒2回、動きは表示の速さ）。
/// 位相は描画と同じ時刻の関数：点滅は`WorkGraphModel.blink`（activeSinceから）、流れは90pt/s（始まりの0.35秒後から）。層は集合・形・色が変わった時だけ作り直す。
struct GraphEffects: UIViewRepresentable {
    struct Ring: Equatable { let id: String; let rect: CGRect; let corner: CGFloat; let color: UIColor; let since: Double }
    struct Spark: Equatable { let id: String; let path: Path; let color: UIColor; let since: Double; let dimmed: Bool }
    let rings: [Ring]
    let sparks: [Spark]
    let now: Double

    func makeUIView(context: Context) -> EffectsView {
        let view = EffectsView()
        view.isUserInteractionEnabled = false
        view.backgroundColor = .clear
        return view
    }

    func updateUIView(_ view: EffectsView, context: Context) { view.update(rings: rings, sparks: sparks, now: now) }

    final class EffectsView: UIView {
        private var layers: [String: [CAShapeLayer]] = [:]

        func update(rings: [Ring], sparks: [Spark], now: Double) {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            defer { CATransaction.commit() }
            var keep = Set<String>()
            for ring in rings {
                let key = "ring-\(ring.id)-\(ring.since)"
                keep.insert(key)
                let pair = layers[key] ?? makeRing(key, ring, now: now)
                let path = UIBezierPath(roundedRect: ring.rect, cornerRadius: ring.corner).cgPath
                pair[0].path = path; pair[0].strokeColor = ring.color.withAlphaComponent(0.22).cgColor
                pair[1].path = path; pair[1].strokeColor = ring.color.cgColor
            }
            for spark in sparks {
                let key = "spark-\(spark.id)-\(spark.since)"
                keep.insert(key)
                let pair = layers[key] ?? makeSpark(key, spark, now: now)
                let path = spark.path.cgPath
                pair[0].path = path; pair[0].strokeColor = spark.color.withAlphaComponent(0.35).cgColor
                pair[1].path = path; pair[1].strokeColor = spark.color.cgColor
                pair.forEach { $0.opacity = spark.dimmed ? 0.75 : 1 }
            }
            for (key, pair) in layers where !keep.contains(key) { pair.forEach { $0.removeFromSuperlayer() }; layers[key] = nil }
        }

        private func shape(_ width: CGFloat) -> CAShapeLayer {
            let layer = CAShapeLayer()
            layer.fillColor = nil
            layer.lineWidth = width
            layer.lineCap = .round
            return layer
        }

        private func makeRing(_ key: String, _ ring: Ring, now: Double) -> [CAShapeLayer] {
            let pair = [shape(9), shape(3)]
            let samples = 32
            let blink = CAKeyframeAnimation(keyPath: "opacity")
            blink.values = (0...samples).map { WorkGraphModel.blink(now: ring.since + 1.6 * Double($0) / Double(samples), activeSince: ring.since) }
            blink.duration = 1.6
            blink.repeatCount = .infinity
            blink.timeOffset = (now - ring.since).truncatingRemainder(dividingBy: 1.6)
            pair.forEach { $0.add(blink, forKey: "blink"); layer.addSublayer($0) }
            layers[key] = pair
            return pair
        }

        private func makeSpark(_ key: String, _ spark: Spark, now: Double) -> [CAShapeLayer] {
            let pair = [shape(5), shape(1.8)]
            let from = -((now - spark.since - 0.35) * 90).truncatingRemainder(dividingBy: 46)
            let flow = CABasicAnimation(keyPath: "lineDashPhase")
            flow.fromValue = from
            flow.toValue = from - 46
            flow.duration = 46.0 / 90
            flow.repeatCount = .infinity
            pair.forEach {
                $0.lineDashPattern = [16, 30]
                $0.add(flow, forKey: "flow")
                layer.addSublayer($0)
            }
            layers[key] = pair
            return pair
        }
    }
}

/// 線と札の色。会話の窓の色（AvatarTone）を基調に、明るい背景でも沈まないよう濃くする。
enum WorkGraphColor {
    static func wire(_ base: Color) -> Color { shade(base, saturation: 1.15, brightness: 0.85) }
    /// 線の中を走る光。同じ色相を明るくする。
    static func spark(_ base: Color) -> Color { shade(base, saturation: 0.45, brightness: 1.3) }

    private static func shade(_ base: Color, saturation: CGFloat, brightness: CGFloat) -> Color {
        var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        UIColor(base).getHue(&h, saturation: &s, brightness: &b, alpha: &a)
        return Color(hue: Double(h), saturation: Double(min(1, s * saturation)), brightness: Double(min(1, b * brightness)))
    }
}

#if targetEnvironment(macCatalyst)
/// Macのトラックパッドとホイールのスクロールを受け、窓の座標（Canvasと同じ）の位置と送り量を渡す。
/// 窓にだけ認識器を付ける（背景の見えない部品がクリックやホバーを奪わない）。触れる操作は受けない。
private struct PeekScrollCatcher: UIViewRepresentable {
    let onScroll: (CGPoint, CGFloat) -> Void

    func makeUIView(context: Context) -> Catcher { Catcher(onScroll: onScroll) }
    func updateUIView(_ view: Catcher, context: Context) { view.onScroll = onScroll }

    final class Catcher: UIView {
        var onScroll: (CGPoint, CGFloat) -> Void
        private let pan = UIPanGestureRecognizer()

        init(onScroll: @escaping (CGPoint, CGFloat) -> Void) {
            self.onScroll = onScroll
            super.init(frame: .zero)
            isUserInteractionEnabled = false
            pan.addTarget(self, action: #selector(scrolled))
            pan.allowedScrollTypesMask = .all
            pan.allowedTouchTypes = []
            pan.cancelsTouchesInView = false
        }

        required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            pan.view?.removeGestureRecognizer(pan)
            window?.addGestureRecognizer(pan)
        }

        @objc private func scrolled(_ pan: UIPanGestureRecognizer) {
            guard pan.state == .changed else { return }
            let delta = -pan.translation(in: self).y
            pan.setTranslation(.zero, in: self)
            if delta != 0 { onScroll(pan.location(in: self), delta) }
        }
    }
}
#endif
