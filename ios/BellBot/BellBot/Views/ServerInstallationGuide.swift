import EnrichedMarkdown
import SwiftUI

struct ServerInstallationGuide: View {
    @Environment(\.dismiss) private var dismiss
    @State private var copiedAIRequest = false

    private var aiRequest: String {
        String(localized: "\(BillingStore.configuration.repositoryUrl.absoluteString)\nこれセットアップしたい")
    }

    private var guideURL: URL {
        AppLanguage.isJapanese ? BillingStore.configuration.serverGuideUrl : BillingStore.configuration.serverGuideUrlEn
    }

    private static var source: String {
        // Only ja and en guides exist; every other language reads the English one.
        let name = AppLanguage.isJapanese ? "server-installation" : "server-installation.en"
        let url = Bundle.main.url(forResource: name, withExtension: "md")!
        // The app shows only the manual steps; the AI-setup part above the marker is the card drawn here.
        return try! String(contentsOf: url, encoding: .utf8).components(separatedBy: "<!-- MANUAL_SETUP_START -->").last!
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    Text("BellTeamサーバーは Mac・Windows PC・Linux で動かします（スマホ単体では動きません）。稼働中なら前の画面でURLを入力してください。")
                        .font(BellTheme.secondaryFont).foregroundStyle(BellTheme.muted)
                    VStack(alignment: .leading, spacing: 14) {
                        HStack(spacing: 12) {
                            SettingsIconTile(symbol: "sparkles", tint: BellTheme.violet, side: 40)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("AIにセットアップを任せる（おすすめ）").font(.headline)
                                Text("PCを操作できるAI（Claude Code・Codex・Cursor 等）へ渡して起動し、表示されたURLを前の画面に入力します。").font(.subheadline).foregroundStyle(BellTheme.muted)
                            }
                        }
                        HStack(spacing: 10) {
                            Button(copiedAIRequest ? "コピーしました" : "URLと依頼文をコピー",
                                   systemImage: copiedAIRequest ? "checkmark" : "doc.on.doc") {
                                UIPasteboard.general.string = aiRequest
                                copiedAIRequest = true
                            }
                            .buttonStyle(.bellPrimary)
                            .accessibilityIdentifier("server-ai-request-copy")
                            ShareLink(item: aiRequest) {
                                Label("AIへ共有", systemImage: "square.and.arrow.up")
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    .padding(18)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .bellCard()
                    MessageText(source: Self.source, accessibilityIdentifier: "server-installation-content")
                        .markdownTheme { List().fontSize(BellTheme.messageFontSize) }
                    Link("PCで読む手順と配布ファイルを開く", destination: guideURL)
                        .buttonStyle(.bellPrimary)
                    ShareLink(item: guideURL) {
                        Label("この手順のURLをPCへ共有", systemImage: "square.and.arrow.up")
                    }
                    .buttonStyle(.bordered)
                }
                .frame(maxWidth: 720, alignment: .leading)
                .padding(24)
                .frame(maxWidth: .infinity)
            }
            // Opaque: a Mac sheet otherwise shows the window's own (dark) material through the text.
            .background(BellBackground())
            .navigationTitle("サーバーの導入ガイド")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("閉じる") { dismiss() }
                        .accessibilityIdentifier("server-installation-close")
                }
            }
        }
        #if targetEnvironment(macCatalyst)
        .frame(minWidth: 640, minHeight: 600)
        #endif
    }
}
