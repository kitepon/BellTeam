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
            .phaseAnimator(working ? [1.0, 0.25] : [1.0]) { dot, opacity in
                dot.opacity(opacity)
            } animation: { _ in
                .easeInOut(duration: 0.8)
            }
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
