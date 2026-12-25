import EnrichedMarkdown
import SwiftUI

struct ServerInstallationGuide: View {
    @Environment(\.dismiss) private var dismiss
    @State private var copiedAIRequest = false

    private var aiRequest: String {
        String(localized: "\(BillingStore.configuration.repositoryUrl.absoluteString)\nこれセットアップしたい")
    }

    /// The manual is published per app language; Japanese sits at the root.
    static func manualURL(language: String) -> URL {
        let id = AppLanguage.supported.contains(language) ? language : "en"
        return URL(string: "https://bellteam.kitepon.dev/\(id == "ja" ? "" : id + "/")manual/getting-started/")!
    }

    private var manualURL: URL {
        Self.manualURL(language: AppLanguage.selected() ?? Bundle.main.preferredLocalizations.first ?? "en")
    }

    private static var source: String {
        // Only ja and en guides exist; every other language reads the English one.
        let name = AppLanguage.isJapanese ? "server-installation" : "server-installation.en"
        let url = Bundle.main.url(forResource: name, withExtension: "md")!
        return try! String(contentsOf: url, encoding: .utf8)
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    VStack(alignment: .leading, spacing: 14) {
                        HStack(spacing: 12) {
                            SettingsIconTile(symbol: "sparkles", tint: BellTheme.violet, side: 40)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("AIにセットアップを任せる").font(.headline)
                                Text("GitHubのURLと依頼文を、PCを操作できるAIへ渡します。").font(.subheadline).foregroundStyle(BellTheme.muted)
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
                                Label("共有", systemImage: "square.and.arrow.up")
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                    .padding(18)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .bellCard()
                    MessageText(source: Self.source, accessibilityIdentifier: "server-installation-content")
                        .markdownTheme { List().fontSize(BellTheme.messageFontSize) }
                    Link("PCで読む手順と配布ファイルを開く", destination: manualURL)
                        .buttonStyle(.bellPrimary)
                    ShareLink(item: manualURL) {
                        Label("この手順をPCへ共有", systemImage: "square.and.arrow.up")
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
