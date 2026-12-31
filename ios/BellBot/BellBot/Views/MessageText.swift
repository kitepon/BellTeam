import EnrichedMarkdown
import SwiftUI

struct MessageText: View, Equatable {
    let source: String
    var fontSize: CGFloat = BellTheme.messageFontSize
    var lineSpacing: CGFloat = 4
    var accessibilityIdentifier: String?
    /// Adds 返信 (the whole message) and 引用して返信 (the selected text) to the selection menu.
    /// A long press on the text selects it, so the bubble itself cannot also own the long press.
    var onReply: (() -> Void)?
    var onForward: (() -> Void)?
    var onQuote: ((String) -> Void)?
    var highlight: MarkdownHighlight?
    @Environment(\.openURL) private var openURL
    @Environment(\.openWorkspacePath) private var openWorkspacePath

    static func == (lhs: MessageText, rhs: MessageText) -> Bool {
        lhs.source == rhs.source && lhs.fontSize == rhs.fontSize
            && lhs.lineSpacing == rhs.lineSpacing
            && lhs.accessibilityIdentifier == rhs.accessibilityIdentifier
            && (lhs.onReply == nil) == (rhs.onReply == nil) && (lhs.onForward == nil) == (rhs.onForward == nil)
            && (lhs.onQuote == nil) == (rhs.onQuote == nil)
            && lhs.highlight == rhs.highlight
    }

    private var quoteActions: [MarkdownSelectionMenuAction] {
        var actions: [MarkdownSelectionMenuAction] = []
        if let onReply {
            actions.append(MarkdownSelectionMenuAction(title: String(localized: "返信"), systemImageName: "arrowshape.turn.up.left") { _ in onReply() })
        }
        if let onForward {
            actions.append(MarkdownSelectionMenuAction(title: String(localized: "転送"), systemImageName: "arrowshape.turn.up.right") { _ in onForward() })
        }
        if let onQuote {
            actions.append(MarkdownSelectionMenuAction(title: String(localized: "引用して返信"), systemImageName: "text.quote") { selected in
                if !selected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { onQuote(selected) }
            })
        }
        return actions
    }

    private static let flags = Md4cFlags(hardSoftBreaks: true)

    private static func theme(fontSize: CGFloat, lineSpacing: CGFloat) -> MarkdownTheme {
        MarkdownTheme {
            MessageDocumentSpacing()
            Paragraph()
                .fontSize(fontSize)
                .foregroundStyle(BellTheme.ink)
                .lineHeight(UIFont.systemFont(ofSize: fontSize).lineHeight + lineSpacing)
            Link().foregroundStyle(BellTheme.violet)
            // The library default is #7A7A80 on #DADADC (3.06:1).
            Code().foregroundStyle(BellTheme.ink).background(BellTheme.line)
            // 既定のtintColorは評価する文脈で値が揺れ、先読みが当たらず描き直しも増える。
            // The library's quote gray is 3.38:1; ink stays above 4.5:1 on every bubble colour.
            Blockquote().foregroundStyle(BellTheme.ink).borderColor(BellTheme.violet)
            TaskList().checkedColor(BellTheme.violet)
        }
    }

    /// 会話の本文を画面の外で組み立てておく。行は最初の配置から完成した本文と高さで出る。
    static func prerender(_ sources: [String], environment: EnvironmentValues) async {
        let shown = environment.openWorkspacePath == nil ? sources
            : await Task.detached(priority: .userInitiated) { sources.map(WorkspacePathLinks.linked) }.value
        await EnrichedMarkdownText.prerender(shown, flags: flags,
                                             theme: theme(fontSize: BellTheme.messageFontSize, lineSpacing: 4),
                                             environment: environment)
    }

    var body: some View {
        EnrichedMarkdownText(openWorkspacePath == nil ? source : WorkspacePathLinks.linked(source), flags: Self.flags)
            .markdownTheme(Self.theme(fontSize: fontSize, lineSpacing: lineSpacing))
            .markdownSelectable(true)
            .markdownSelectionColor(BellTheme.violet)
            .markdownSelectionMenu(.init(copyAsMarkdownLabel: String(localized: "Markdownとしてコピー"), customActions: quoteActions))
            .markdownHighlight(highlight)
            .markdownTaskListItemToggleEnabled(false)
            .onLinkPress { url in
                if let path = WorkspacePathLinks.path(from: url) { openWorkspacePath?(path) } else { openURL(url) }
            }
            .accessibilityIdentifier(accessibilityIdentifier ?? "")
    }
}

private struct MessageDocumentSpacing: MarkdownThemeContent {
    func apply(to config: inout MarkdownStyleConfig, traitCollection: UITraitCollection) {
        config.allowTrailingMargin = false
    }
}
