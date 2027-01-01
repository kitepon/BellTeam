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
    /// The side pane: keep the loaded page for the next visit. `requestID` tells a restored request from a new one.
    var keep = false
    var requestID = UUID()
    var onClose: (() -> Void)? = nil
    @EnvironmentObject private var store: AppStore
    @Environment(\.dismiss) private var dismiss
    @StateObject private var machine = StateMachineRunner("workspace-panel.machine.json")
    @State private var failureReason = ""
    @State private var panel: PanelWebCache.Panel?
    /// The finished page draws its own ×.
    @State private var panelHasClose = false

    var body: some View {
        NavigationStack {
            Group {
                if machine.isIn("page.loading") {
                    ProgressView("ワークスペースを開いています").frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if machine.isIn("page.ready") {
                    // The page runs to the bottom edge; the keyboard safe area still pushes it up.
                    if let panel { PanelWebView(panel: panel, cache: store.panelCache).id(ObjectIdentifier(panel)).ignoresSafeArea(.container, edges: .bottom) }
                } else {
                    VStack(spacing: 12) {
                        Text("ワークスペースを開けませんでした").font(.headline)
                        Text(failureReason).font(.footnote).foregroundStyle(BellTheme.muted).multilineTextAlignment(.center)
                        Button("再試行") { Task { await open() } }.buttonStyle(.borderedProminent)
                    }
                    .padding().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            // Without the header the sheet's rounded corners would clip the panel's ≡ and ×.
            .padding(.top, headerHidden && onClose == nil ? 16 : 0)
            .background(headerHidden ? Self.panelBackground.ignoresSafeArea() : nil)
            .navigationTitle("ワークスペース")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .topBarTrailing) { Button("閉じる") { close() } } }
            .toolbar(headerHidden ? .hidden : .visible, for: .navigationBar)
        }
        // A downward swipe belongs to the page (the live browser scrolls with it); the sheet closes with its button.
        .interactiveDismissDisabled()
        .task { await open() }
    }

    private var headerHidden: Bool { machine.isIn("page.ready") && panelHasClose }

    /// The panel's own `--bg` (workspace panel CSS), so the inset looks like part of its top bar.
    private static let panelBackground = Color(UIColor { $0.userInterfaceStyle == .dark
        ? UIColor(red: 0x14 / 255, green: 0x16 / 255, blue: 0x1F / 255, alpha: 1)
        : UIColor(red: 0xF8 / 255, green: 0xF8 / 255, blue: 0xFB / 255, alpha: 1) })

    private func close() { onClose?() ?? dismiss() }

    private func open() async {
        machine.take("OPEN")
        // Taken before the ticket request, so the key names the language that request carries.
        let cacheKey = PanelWebCache.key(botId: botId, roomId: roomId, rail: rail)
        guard let origin = store.serverURL else { fail(String(localized: "接続先が設定されていません")); return }
        if keep, let kept = store.panelCache.panel(for: cacheKey, requestID: requestID, navigates: path != nil || tab != nil) {
            show(kept)
            return
        }
        do {
            var url = try await store.api.workspacePanelURL(origin: origin, botId: botId, roomId: roomId, path: path)
            let extra = [("rail", rail), ("tab", tab)].compactMap { name, value in value.map { URLQueryItem(name: name, value: $0) } }
            if !extra.isEmpty, var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
                parts.queryItems = (parts.queryItems ?? []) + extra
                url = parts.url ?? url
            }
            let loading = PanelWebCache.Panel(url: url, key: cacheKey, requestID: requestID, webDataStore: store.webDataStore)
            if keep { loading.onLoaded = { [weak cache = store.panelCache] in cache?.insert($0) } }
            show(loading)
        }
        catch { fail(error.localizedDescription) }
    }

    private func fail(_ reason: String) {
        failureReason = reason
        machine.take("FAILED")
    }

    private func show(_ next: PanelWebCache.Panel) {
        // `next` is weak: these closures are stored on the page itself (F94).
        next.onFailure = { [weak cache = store.panelCache, weak next] reason in if let next { cache?.discard(next) }; fail(reason) }
        // A dead WebContent process is read again once; a page that keeps dying shows the retry button.
        next.onTerminate = { [weak cache = store.panelCache, weak next] in
            if let next { cache?.discard(next) }
            if machine.take("DIED") { Task { await open() } }
            else { fail(URLError(.networkConnectionLost).localizedDescription) }
        }
        next.onHeader = { panelHasClose = $0 }
        next.onClose = { close() }
        panelHasClose = next.hasClose
        panel = next
        machine.take("SHOWN")
    }
}

private struct PanelWebView: UIViewRepresentable {
    let panel: PanelWebCache.Panel
    let cache: PanelWebCache

    func makeCoordinator() -> (PanelWebCache.Panel, PanelWebCache) { (panel, cache) }

    func makeUIView(context: Context) -> UIView {
        let container = UIView()
        panel.webView.frame = container.bounds
        panel.webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        container.addSubview(panel.webView)
        return container
    }

    func updateUIView(_ uiView: UIView, context: Context) {}

    /// Out of the window, the page sees `document.hidden` and pauses its streams.
    static func dismantleUIView(_ uiView: UIView, coordinator: (PanelWebCache.Panel, PanelWebCache)) {
        uiView.subviews.forEach { $0.removeFromSuperview() }
        coordinator.1.release(coordinator.0)
    }
}

/// At most two loaded workspace pages, newest use kept (conversation.md「ワークスペース枠」).
@MainActor
final class PanelWebCache {
    static let limit = 2
    /// The panel session's own lifetime on the server.
    static let lifetime: TimeInterval = 12 * 60 * 60

    /// The language is part of the key: a page loaded in another one is not shown again (workspace README "パネルの表示言語").
    static func key(botId: String?, roomId: String?, rail: String?) -> String { [botId, roomId, rail, AppLanguage.locale.identifier].map { $0 ?? "" }.joined(separator: "|") }

    /// One page, its web view and its delegate (the web view holds the delegate weakly).
    final class Panel: NSObject, WKNavigationDelegate {
        let url: URL
        let key: String
        var requestID: UUID
        let createdAt = Date()
        var lastUsedAt = Date()
        let webView: WKWebView
        var onFailure: (String) -> Void = { _ in }
        var onTerminate: () -> Void = {}
        var onLoaded: ((Panel) -> Void)?
        var onHeader: (Bool) -> Void = { _ in }
        var onClose: () -> Void = {}
        /// Judged from the page on show, so a login page or a link elsewhere brings the app's header back.
        var hasClose: Bool { !refused && WorkspacePanelFrame.isPanel(webView.url, server: url) }
        private var refused = false

        init(url: URL, key: String, requestID: UUID, webDataStore: WKWebsiteDataStore) {
            self.url = url
            self.key = key
            self.requestID = requestID
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = webDataStore
            webView = WKWebView(frame: .zero, configuration: configuration)
            // The served page has no viewport-fit=cover, so the automatic inset would leave a blank band under it.
            webView.scrollView.contentInsetAdjustmentBehavior = .never
            super.init()
            webView.navigationDelegate = self
            webView.load(URLRequest(url: url))
        }

        var onScreen: Bool { webView.window != nil }

        /// Ends the page's sockets and media now, not when the view is freed.
        func close() {
            forget()
            webView.stopLoading()
            webView.navigationDelegate = nil
            webView.removeFromSuperview()
            if let blank = URL(string: "about:blank") { webView.load(URLRequest(url: blank)) }
        }

        /// The closures hold the view that showed the page, and that view's state holds the page.
        func forget() {
            onFailure = { _ in }
            onTerminate = {}
            onLoaded = nil
            onHeader = { _ in }
            onClose = {}
        }

        // The panel's × is a link to the close address: the main frame closes the app's frame, a preview iframe gets nothing.
        // A link to another site opens in the system browser; the panel stays on the server's origin.
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            if let target = action.request.url, WorkspacePanelFrame.hostsClose(url), WorkspacePanelFrame.isClose(target, server: url) {
                if action.targetFrame?.isMainFrame == true { onClose() }
                return .cancel
            }
            guard action.navigationType == .linkActivated, let target = action.request.url,
                  target.host != webView.url?.host else { return .allow }
            await UIApplication.shared.open(target)
            return .cancel
        }

        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
            if response.isForMainFrame, let http = response.response as? HTTPURLResponse { refused = http.statusCode >= 400 }
            return .allow
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            if !refused { onLoaded?(self) }
            onLoaded = nil
            onHeader(hasClose)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { onTerminate() }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { onFailure(error.localizedDescription) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { onFailure(error.localizedDescription) }
    }

    private(set) var panels: [String: Panel] = [:]
    private var memoryWarning: NSObjectProtocol?

    init() {
        memoryWarning = NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.removeOffscreen() }
        }
    }

    deinit { if let memoryWarning { NotificationCenter.default.removeObserver(memoryWarning) } }

    /// The kept page for a visit, or nil when it must be read again. A request that names a file or tab reuses
    /// only the page it loaded itself, so returning to its conversation keeps the page.
    func panel(for key: String, requestID: UUID, navigates: Bool, now: Date = Date()) -> Panel? {
        guard let kept = panels[key], !kept.onScreen else { return nil }
        if now.timeIntervalSince(kept.createdAt) >= Self.lifetime || (navigates && kept.requestID != requestID) {
            discard(kept)
            return nil
        }
        kept.requestID = requestID
        kept.lastUsedAt = now
        return kept
    }

    func insert(_ panel: Panel) {
        if let old = panels[panel.key], old !== panel { discard(old) }
        panels[panel.key] = panel
        while panels.count > Self.limit, let oldest = panels.values.min(by: { $0.lastUsedAt < $1.lastUsedAt }) { discard(oldest) }
    }

    /// The view left the page: a kept one stays without the view, any other (not kept, still loading) ends now.
    func release(_ panel: Panel) {
        guard panels[panel.key] === panel else { return panel.close() }
        panel.forget()
        panel.onTerminate = { [weak self, weak panel] in if let panel { self?.discard(panel) } }
        panel.onFailure = { [weak self, weak panel] _ in if let panel { self?.discard(panel) } }
    }

    func discard(_ panel: Panel) {
        guard panels[panel.key] === panel else { return }
        panels[panel.key] = nil
        // A page still on screen is left to its view; it is only no longer kept.
        if !panel.onScreen { panel.close() }
    }

    func removeAll() {
        let all = Array(panels.values)
        panels = [:]
        all.forEach { $0.close() }
    }

    /// Reconnected events (the server may have restarted) and memory warnings: what is not being looked at goes.
    func removeOffscreen() {
        panels.values.filter { !$0.onScreen }.forEach(discard)
    }

    /// Deleted members and rooms.
    func prune(keeping ids: Set<String>) {
        panels.values.filter { panel in !panel.key.split(separator: "|").contains { ids.contains(String($0)) } }.forEach(discard)
    }
}
