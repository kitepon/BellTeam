import SwiftUI
import WebKit

/// The thin frame around the server's workspace panel (workspace-panel): the app only gets the ticket and shows the page.
struct WorkspacePanelView: View {
    let botId: String?
    var roomId: String? = nil
    let path: String?
    /// Set when shown in the side pane (no sheet to dismiss).
    var rail: String? = nil
    var tab: String? = nil
    var onClose: (() -> Void)? = nil
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @State private var phase: Phase = .loading

    enum Phase: Equatable { case loading, ready(URL), failed(String) }

    var body: some View {
        NavigationStack {
            Group {
                switch phase {
                case .loading:
                    ProgressView("ワークスペースを開いています").frame(maxWidth: .infinity, maxHeight: .infinity)
                case .ready(let url):
                    PanelWebView(url: url, webDataStore: store.webDataStore) { phase = .failed($0) }
                case .failed(let reason):
                    VStack(spacing: 12) {
                        Text("ワークスペースを開けませんでした").font(.headline)
                        Text(reason).font(.footnote).foregroundStyle(BellTheme.muted).multilineTextAlignment(.center)
                        Button("再試行") { Task { await open() } }.buttonStyle(.borderedProminent)
                    }
                    .padding().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .navigationTitle("ワークスペース")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("閉じる") { onClose?() ?? dismiss() } } }
        }
        .task { await open() }
    }

    private func open() async {
        phase = .loading
        guard let origin = store.serverURL else { phase = .failed(String(localized: "接続先が設定されていません")); return }
        do {
            var url = try await store.api.workspacePanelURL(origin: origin, botId: botId, roomId: roomId, path: path)
            let extra = [("rail", rail), ("tab", tab)].compactMap { name, value in value.map { URLQueryItem(name: name, value: $0) } }
            if !extra.isEmpty, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                parts.queryItems = (parts.queryItems ?? []) + extra
                url = parts.url ?? url
            }
            phase = .ready(url)
        }
        catch { phase = .failed(error.localizedDescription) }
    }
}

private struct PanelWebView: UIViewRepresentable {
    let url: URL
    let webDataStore: WKWebsiteDataStore
    let onFailure: (String) -> Void

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = webDataStore
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.load(URLRequest(url: url))
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(onFailure: onFailure) }

    final class Coordinator: NSObject, WKNavigationDelegate {
        let onFailure: (String) -> Void
        init(onFailure: @escaping (String) -> Void) { self.onFailure = onFailure }

        // A link to another site opens in the system browser; the panel stays on the server's origin.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard action.navigationType == .linkActivated, let target = action.request.url,
                  target.host != webView.url?.host else { return .allow }
            await UIApplication.shared.open(target)
            return .cancel
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { onFailure(error.localizedDescription) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { onFailure(error.localizedDescription) }
    }
}
