import SwiftUI

struct BotPresenceDot: View {
    let online: Bool
    let working: Bool
    let size: CGFloat

    var body: some View {
        Circle()
            .fill(working ? Color.red : online ? BellTheme.mint : BellTheme.line)
            .frame(width: size, height: size)
            .overlay(Circle().strokeBorder(.white, lineWidth: 2))
            .breathing(working, low: 0.25, duration: 0.8)
            .accessibilityElement()
            .accessibilityLabel(working ? "仕事中" : online ? "オンライン・待機中" : "オフライン")
    }
}

/// `×N` before a member's name while it runs clones. Never truncates; the name gives up the width.
struct CloneCountBadge: View {
    let total: Int

    var body: some View {
        Text(verbatim: "×\(total)")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(BellTheme.violetText)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .background(BellTheme.pill(BellTheme.violet), in: Capsule())
            .fixedSize()
    }
}

struct BotFastModeBadge: View {
    var body: some View {
        Text("⚡ ファスト")
            .font(.caption2.weight(.semibold))
            .foregroundStyle(BellTheme.violet)
            .lineLimit(1)
            .accessibilityLabel("ファストモード中")
    }
}

extension View {
    /// Fades between 1 and `low` for as long as `active`, on Core Animation so the app renders nothing while it runs.
    /// (`phaseAnimator` / repeating `symbolEffect` re-render in the app every frame.)
    func breathing(_ active: Bool, low: Double, duration: Double) -> some View {
        opacity(active ? 0 : 1)
            .overlay { if active { Breathing(content: self, low: low, duration: duration).accessibilityHidden(true) } }
    }
}

private struct Breathing<Content: View>: UIViewRepresentable {
    let content: Content
    let low: Double
    let duration: Double

    func makeUIView(context: Context) -> BreathingView { BreathingView(hosting(context), low: low, duration: duration) }
    func updateUIView(_ view: BreathingView, context: Context) { view.hosted.configuration = hosting(context) }

    /// The whole environment goes along, so the copy keeps the caller's font and foreground style.
    private func hosting(_ context: Context) -> any UIContentConfiguration {
        let environment = context.environment
        return UIHostingConfiguration { content.environment(\.self, environment) }.margins(.all, 0).minSize(width: 0, height: 0)
    }
}

private final class BreathingView: UIView {
    let hosted: UIView & UIContentView
    private let fade = CABasicAnimation(keyPath: "opacity")

    init(_ configuration: any UIContentConfiguration, low: Double, duration: Double) {
        hosted = configuration.makeContentView()
        super.init(frame: .zero)
        isUserInteractionEnabled = false
        hosted.clipsToBounds = false
        addSubview(hosted)
        fade.fromValue = 1
        fade.toValue = low
        fade.duration = duration
        fade.autoreverses = true
        fade.repeatCount = .infinity
        fade.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        fade.isRemovedOnCompletion = false
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        hosted.frame = bounds
    }

    /// The system drops layer animations of a view that left its window.
    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil, layer.animation(forKey: "fade") == nil { layer.add(fade, forKey: "fade") }
    }
}
