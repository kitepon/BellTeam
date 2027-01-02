import SwiftUI
import UIKit

// 工程表の「図面」。一度に一枚、サーバーが置いた座標のまま描く。
// 通信の形と動きは docs/architecture/modules/diagram-view/app-contract.md。

struct LatticeDiagramView: View {
    @EnvironmentObject private var store: AppStore
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ObservedObject var model: DiagramModel
    let lookup: (String?) -> LatticePerson?
    /// A task's 詳細 covers the view: Esc belongs to it.
    let detailOpen: Bool
    /// Back from the first diagram of a 「図面で見る」 visit.
    let leaveVisit: () -> Void
    let openTask: (String) -> Void
    @State private var listing: Listing?
    /// Counts presses of the zoom-out button.
    @State private var fits = 0

    struct Listing: Identifiable {
        let id: String
        let title: String
        let related: [DiagramRelated]
        let tasks: [DiagramTask]
    }

    private var diagram: Diagram? { model.snapshot?.status == "ready" ? model.snapshot?.diagram : nil }
    private var canLeave: Bool { model.path.previous != nil || model.path.task != nil }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if let text = notice { Text(text).font(.system(size: 12.5)).foregroundStyle(LatticePalette.muted).padding(.horizontal, 12) }
            ZStack {
                if let diagram {
                    let boxes = diagram.nodes.filter { $0.kind != "group" }
                    DiagramCanvas(level: model.path.current, size: CGSize(width: diagram.width, height: diagram.height),
                                  focus: (boxes.first { $0.focus == true } ?? diagram.nodes.first { $0.focus == true })?.frame,
                                  top: boxes.min { ($0.frame.minY, $0.frame.minX) < ($1.frame.minY, $1.frame.minX) }?.frame,
                                  fits: fits, keep: { model.keep($0, level: $1) }) {
                        DiagramBoard(diagram: diagram, reduceMotion: reduceMotion, press: press)
                    }
                    .id(model.path.current.uid)
                } else {
                    message
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            // 左端からの送りで一つ戻る（iPhone・iPad）。
            .overlay(alignment: .leading) {
                if canLeave {
                    Color.clear.frame(width: 18).contentShape(Rectangle())
                        .gesture(DragGesture(minimumDistance: 20).onEnded { if $0.translation.width > 50 { goBack() } })
                        .accessibilityHidden(true)
                }
            }
            if diagram != nil { legend }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("lattice-view-diagram")
        .task(id: "\(model.request)-\(scenePhase == .active)") {
            guard scenePhase == .active else { return }
            await model.run(api: store.api)
        }
        .sheet(item: $listing) { list(for: $0) }
    }

    private func goBack() {
        if !model.back(), model.path.task != nil { leaveVisit() }
    }

    private var backButton: some View {
        Button(action: goBack) {
            Label(model.path.previous.map { $0.title ?? String(localized: "図面") } ?? String(localized: "工程の詳細"), systemImage: "chevron.left")
                .lineLimit(1)
        }
        .buttonStyle(.bordered).controlSize(.small)
        .accessibilityIdentifier("diagram-back")
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            let crumbs = model.snapshot?.path ?? []
            if canLeave || !crumbs.isEmpty {
                HStack(spacing: 8) {
                    if canLeave {
                        if detailOpen { backButton } else { backButton.keyboardShortcut(.cancelAction) }
                    }
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            // The levels above, as the server names them (a 「図面で見る」 visit starts below the top).
                            ForEach(crumbs) { crumb in
                                Button(crumb.title ?? "") { model.open(crumb.id, title: crumb.title) }
                                    .font(.system(size: 12.5)).buttonStyle(.bordered).controlSize(.small)
                                Image(systemName: "chevron.right").font(.system(size: 9)).foregroundStyle(LatticePalette.muted)
                            }
                        }
                    }
                }
            }
            // The title has its own line and wraps, so a long one is never clipped.
            HStack(spacing: 8) {
                Text(verbatim: diagram?.title ?? "").font(.system(size: 14, weight: .bold)).foregroundStyle(LatticePalette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if let diagram {
                    Button { fits += 1 } label: { Image(systemName: "arrow.down.right.and.arrow.up.left") }
                        .buttonStyle(.bordered).controlSize(.small)
                        .accessibilityLabel("縮小")
                        .accessibilityIdentifier("diagram-fit")
                    if diagram.hasList {
                        Button {
                            listing = Listing(id: diagram.id, title: diagram.title ?? "", related: diagram.related ?? [], tasks: diagram.tasks ?? [])
                        } label: { Label("一覧", systemImage: "list.bullet") }
                            .buttonStyle(.bordered).controlSize(.small)
                            .accessibilityIdentifier("diagram-list")
                    }
                }
            }
        }
        .padding(.horizontal, 12)
    }

    private var notice: String? {
        guard let diagram else { return nil }
        if model.connection == .reconnecting { return String(localized: "再接続しています。前の図面を表示しています。") }
        if (model.snapshot?.degraded ?? []).contains("source") { return String(localized: "図面を読み直せませんでした。前の図面を表示しています。") }
        let visitStart = model.path.task != nil && model.path.previous == nil
        if visitStart, diagram.kind == "index", !diagram.nodes.contains(where: { $0.focus == true }) {
            return String(localized: "この工程の部品は図面にありません。")
        }
        return nil
    }

    @ViewBuilder private var message: some View {
        if model.connection == .failed {
            LatticeEmptyState(symbol: "person.crop.circle.badge.exclamationmark", title: LatticeText.login, detail: "")
        } else if model.unavailable {
            LatticeEmptyState(symbol: "wifi.exclamationmark", title: String(localized: "図面を表示できません"),
                              detail: String(localized: "サーバーの準備ができると表示します。"), action: (String(localized: "もう一度"), { model.retry() }))
        } else {
            switch model.snapshot?.status {
            case "building":
                LatticeEmptyState(symbol: "hourglass", title: String(localized: "図面を作っています"), detail: String(localized: "できあがると自動で表示します。"))
            case "empty":
                LatticeEmptyState(symbol: "square.dashed", title: String(localized: "図面はありません"), detail: String(localized: "リポジトリに図面が追加されると表示します。"))
            case "failed":
                LatticeEmptyState(symbol: "exclamationmark.triangle", title: String(localized: "図面を作れませんでした"),
                                  detail: String(localized: "もう一度読み込んでください。"), action: (String(localized: "もう一度"), { model.retry() }))
            default:
                VStack(spacing: 10) {
                    ProgressView().controlSize(.large)
                    if model.connection == .reconnecting { Text("再接続中").font(.system(size: 12)).foregroundStyle(LatticePalette.muted) }
                }
            }
        }
    }

    private var legend: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 14) {
                Label("作業中", systemImage: "hammer.fill").foregroundStyle(BellTheme.violetText)
                ForEach(DiagramMark.allCases.reversed(), id: \.self) { mark in
                    Label(mark.word, systemImage: mark.symbol).foregroundStyle(mark.color)
                }
                if model.path.task != nil { Label("この工程", systemImage: "scope").foregroundStyle(LatticePalette.ink) }
            }
            .font(.system(size: 11.5, weight: .semibold))
            .padding(.horizontal, 12).padding(.bottom, 8)
        }
    }

    private func press(_ node: DiagramNode) {
        if let opens = node.opens {
            model.open(opens, title: node.title)
        } else if node.hasList {
            listing = Listing(id: node.id, title: node.title ?? "", related: node.related ?? [], tasks: node.tasks ?? [])
        }
    }

    private func list(for listing: Listing) -> some View {
        NavigationStack {
            List {
                if !listing.related.isEmpty {
                    Section("流れと状態") {
                        ForEach(listing.related) { item in
                            Button {
                                self.listing = nil
                                model.open(item.id, title: item.title)
                            } label: {
                                HStack(spacing: 8) {
                                    Text(verbatim: item.title ?? "")
                                    Spacer(minLength: 4)
                                    if item.working == true { Image(systemName: "hammer.fill").foregroundStyle(BellTheme.violet).accessibilityLabel("作業中") }
                                    ForEach(DiagramMark.of(item.marks), id: \.self) { mark in
                                        Image(systemName: mark.symbol).foregroundStyle(mark.color).accessibilityLabel(mark.word)
                                    }
                                }
                            }
                        }
                    }
                }
                if !listing.tasks.isEmpty {
                    Section("工程") {
                        ForEach(listing.tasks) { task in
                            let person = lookup(task.owner)
                            Button {
                                self.listing = nil
                                openTask(task.id)
                            } label: {
                                HStack(spacing: 8) {
                                    LatticeAvatar(person: person, size: 20)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(verbatim: task.title ?? "")
                                        Text(verbatim: "\(latticeName(person)) · \(LatticeTaskState(task.state).badge)")
                                            .font(.system(size: 12)).foregroundStyle(LatticePalette.muted)
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(Text(verbatim: listing.title))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("閉じる") { self.listing = nil }.keyboardShortcut(.cancelAction) } }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: Board

/// One diagram in layout units (the server's coordinates).
struct DiagramBoard: View {
    let diagram: Diagram
    let reduceMotion: Bool
    let press: (DiagramNode) -> Void

    var body: some View {
        ZStack(alignment: .topLeading) {
            // Groups lie behind the lines, the boxes above them.
            ForEach(diagram.nodes.filter { $0.kind == "group" }) { box($0) }
            ForEach(diagram.edges) { edge($0, in: diagram.edges) }
            ForEach(diagram.nodes.filter { $0.kind != "group" }) { box($0) }
        }
        .frame(width: diagram.width, height: diagram.height, alignment: .topLeading)
        .animation(reduceMotion ? nil : .spring(response: 0.45, dampingFraction: 0.85), value: diagram)
    }

    private func box(_ node: DiagramNode) -> some View {
        let marks = DiagramMark.of(node.marks)
        let working = node.working == true
        let group = node.kind == "group"
        let round = ["state", "final", "any"].contains(node.kind ?? "")
        let corner: CGFloat = round ? node.h / 2 : 12
        let shape = RoundedRectangle(cornerRadius: corner, style: .continuous)
        let title = node.kind == "any" ? String(localized: "どの状態からでも") : node.title ?? ""
        var words = [title]
        if let note = node.note { words.append(note) }
        if working { words.append(String(localized: "作業中")) }
        words += marks.map(\.word)
        if node.focus == true { words.append(String(localized: "この工程")) }
        return VStack(spacing: 2) {
            HStack(spacing: 4) {
                if node.initial == true { Image(systemName: "arrowtriangle.right.fill").font(.system(size: 9)) }
                Text(verbatim: title).font(.system(size: 14, weight: .semibold)).lineLimit(3).multilineTextAlignment(.center)
            }
            if let note = node.note { Text(verbatim: note).font(.system(size: 11)).foregroundStyle(LatticePalette.muted).lineLimit(2) }
        }
        .foregroundStyle(LatticePalette.ink)
        .padding(6)
        .frame(width: node.w, height: node.h, alignment: group ? .topLeading : .center)
        .background {
            if !group { shape.fill(LatticePalette.surface) }
            if let fill = marks.first { shape.fill(fill.color.opacity(0.18)) }
        }
        .overlay { shape.strokeBorder(marks.first?.color ?? LatticePalette.line, style: StrokeStyle(lineWidth: 1.2, dash: group ? [6, 4] : [])) }
        .overlay { if node.kind == "final" { shape.inset(by: 4).stroke(LatticePalette.line, lineWidth: 1) } }
        .overlay { if node.focus == true { shape.inset(by: -4).stroke(LatticePalette.ink, lineWidth: 3) } }
        .overlay { if working { DiagramBlink(color: marks.first?.color ?? BellTheme.violet, corner: corner, reduceMotion: reduceMotion) } }
        .overlay(alignment: .topTrailing) {
            HStack(spacing: 2) {
                if node.focus == true { Image(systemName: "scope") }
                if working { Image(systemName: "hammer.fill").foregroundStyle(BellTheme.violet) }
                ForEach(marks, id: \.self) { Image(systemName: $0.symbol).foregroundStyle($0.color) }
            }
            .font(.system(size: 14))
            .padding(.horizontal, 2)
            .background(LatticePalette.surface, in: Capsule())
            .offset(x: -8, y: -10)
        }
        .contentShape(shape)
        .onTapGesture { press(node) }
        .allowsHitTesting(!group || node.opens != nil || node.hasList)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(words.joined(separator: "、"))
        .accessibilityAddTraits(node.opens != nil || node.hasList ? .isButton : [])
        .accessibilityAction { press(node) }
        .accessibilityIdentifier("diagram-node-\(node.id)")
        .position(x: node.frame.midX, y: node.frame.midY)
    }

    @ViewBuilder private func edge(_ edge: DiagramEdge, in edges: [DiagramEdge]) -> some View {
        let points = edge.line
        if points.count > 1 {
            let mark = DiagramMark.of(edge.marks).first
            let color = mark?.color ?? (edge.working == true ? BellTheme.violet : LatticePalette.muted)
            let lifeline = edge.style == "lifeline"
            let dash: [CGFloat] = edge.style == "answer" ? [6, 4] : lifeline ? [3, 4] : []
            Path { $0.addLines(points) }
                .stroke(color, style: StrokeStyle(lineWidth: lifeline ? 0.8 : edge.working == true ? 2.4 : 1.4, dash: dash))
                .accessibilityHidden(true)
            if !lifeline { arrow(points[points.count - 2], points[points.count - 1]).fill(color).accessibilityHidden(true) }
            let label = [mark?.word, edge.label].compactMap { $0 }.joined(separator: " ")
            if !label.isEmpty {
                let middle = points.count % 2 == 1 ? points[points.count / 2]
                    : CGPoint(x: (points[points.count / 2 - 1].x + points[points.count / 2].x) / 2,
                              y: (points[points.count / 2 - 1].y + points[points.count / 2].y) / 2)
                Text(verbatim: label).font(.system(size: 11)).foregroundStyle(color).lineLimit(1)
                    .padding(.horizontal, 3).background(LatticePalette.canvas.opacity(0.9), in: Capsule())
                    .position(x: middle.x, y: middle.y + edge.labelOffset(in: edges))
            }
        }
    }

    private func arrow(_ from: CGPoint, _ to: CGPoint) -> Path {
        let angle = atan2(to.y - from.y, to.x - from.x)
        return Path { path in
            path.move(to: to)
            for side in [-0.45, 0.45] { path.addLine(to: CGPoint(x: to.x - 9 * cos(angle + side), y: to.y - 9 * sin(angle + side))) }
            path.closeSubpath()
        }
    }
}

/// Blinking from the device clock: every box in the same phase; a steady thick outline with Reduce Motion.
private struct DiagramBlink: View {
    let color: Color
    let corner: CGFloat
    let reduceMotion: Bool

    var body: some View {
        let outline = RoundedRectangle(cornerRadius: corner, style: .continuous).strokeBorder(color, lineWidth: 3.5)
        if reduceMotion {
            outline
        } else {
            TimelineView(.periodic(from: Date(timeIntervalSince1970: 0), by: 0.8)) { timeline in
                outline.opacity(Int(timeline.date.timeIntervalSince1970 / 0.8) % 2 == 0 ? 1 : 0.15)
            }
        }
    }
}

// MARK: Pan and zoom

/// UIScrollView: pinch, drag, trackpad, and a position that can be read and put back (iOS 17 SwiftUI cannot).
struct DiagramCanvas<Content: View>: UIViewRepresentable {
    let level: DiagramLevel
    let size: CGSize
    let focus: CGRect?
    let top: CGRect?
    let fits: Int
    let keep: (DiagramViewport, UUID) -> Void
    @ViewBuilder let content: () -> Content

    func makeCoordinator() -> Coordinator { Coordinator(content: AnyView(content())) }

    func makeUIView(context: Context) -> DiagramSurface {
        let view = DiagramSurface()
        view.delegate = context.coordinator
        view.maximumZoomScale = 3
        view.contentInsetAdjustmentBehavior = .never
        let hosted: UIView = context.coordinator.host.view
        hosted.backgroundColor = .clear
        view.addSubview(hosted)
        view.hosted = hosted
        view.fits = fits
        return view
    }

    func updateUIView(_ view: DiagramSurface, context: Context) {
        context.coordinator.host.rootView = AnyView(content())
        context.coordinator.keep = { [keep, uid = level.uid] in keep($0, uid) }
        view.start = level.viewport
        view.focus = focus
        view.top = top
        view.natural = size
        if view.fits != fits {
            view.fits = fits
            view.setZoomScale(view.minimumZoomScale, animated: true)
        }
    }

    final class Coordinator: NSObject, UIScrollViewDelegate {
        let host: UIHostingController<AnyView>
        var keep: (DiagramViewport) -> Void = { _ in }

        init(content: AnyView) {
            host = UIHostingController(rootView: content)
            host.safeAreaRegions = []
        }

        func viewForZooming(in scrollView: UIScrollView) -> UIView? { host.view }
        func scrollViewDidZoom(_ scrollView: UIScrollView) { (scrollView as? DiagramSurface)?.centre() }
        // Only the user's own moves are kept (layout also moves the offset).
        func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) { if !decelerate { save(scrollView) } }
        func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { save(scrollView) }
        func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) { save(scrollView) }
        private func save(_ view: UIScrollView) { keep(DiagramViewport(scale: view.zoomScale, offset: view.contentOffset)) }
    }
}

final class DiagramSurface: UIScrollView {
    weak var hosted: UIView?
    var start: DiagramViewport?
    var focus: CGRect?
    var top: CGRect?
    var fits = 0
    var natural = CGSize.zero { didSet { if natural != oldValue { setNeedsLayout() } } }
    private var laid = CGSize.zero

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let hosted, bounds.width > 0, bounds.height > 0, natural.width > 0, natural.height > 0 else { return }
        if laid != natural {
            let first = laid == .zero
            let scale = first ? nil : zoomScale
            minimumZoomScale = 0.05
            zoomScale = 1
            hosted.frame = CGRect(origin: .zero, size: natural)
            contentSize = natural
            // Opens readable; pinch or the button shows the whole.
            minimumZoomScale = DiagramViewport.fit(natural, in: bounds.size)
            let opening = start ?? .opening(natural, in: bounds.size, focus: focus, top: top)
            zoomScale = scale ?? opening.scale
            laid = natural
            centre()
            if first { contentOffset = opening.offset }
        } else {
            centre()
        }
    }

    /// A diagram smaller than the view sits in its middle.
    func centre() {
        let x = max(0, (bounds.width - contentSize.width) / 2), y = max(0, (bounds.height - contentSize.height) / 2)
        let inset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
        if contentInset != inset { contentInset = inset }
    }
}
