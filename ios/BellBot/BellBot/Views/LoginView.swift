import SwiftUI
import WebKit

/// Read-only probe for a local BellTeam server on Mac Catalyst (`GET http://localhost:18891/api/session`, 1.5s timeout).
enum LocalServerProbe {
    static let defaultAddress = "http://localhost:18891"
    static let defaultURL = URL(string: defaultAddress)!

    static func isReachable(baseURL: URL = defaultURL, session: URLSession? = nil) async -> Bool {
        let endpoint = baseURL.appending(path: "api/session")
        var request = URLRequest(url: endpoint)
        request.httpMethod = "GET"
        request.timeoutInterval = 1.5
        let client: URLSession
        let ownsSession: Bool
        if let session {
            client = session
            ownsSession = false
        } else {
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 1.5
            config.timeoutIntervalForResource = 1.5
            client = URLSession(configuration: config)
            ownsSession = true
        }
        defer { if ownsSession { client.invalidateAndCancel() } }
        do {
            let (_, response) = try await client.data(for: request)
            guard let http = response as? HTTPURLResponse else { return false }
            return (200..<500).contains(http.statusCode)
        } catch {
            return false
        }
    }
}

struct ServerSetupView: View {
    @EnvironmentObject private var store: AppStore
    @State private var address = ""
    @State private var errorText: String?
    @State private var showingInstallationGuide = false
    @State private var localServerDetected = false

    var body: some View {
        ZStack {
            BellBackground()
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    Image("BellAppIcon")
                        .resizable()
                        .scaledToFill()
                        .frame(width: 106, height: 106)
                        .clipShape(RoundedRectangle(cornerRadius: 30, style: .continuous))
                    Text("BellTeamを始める")
                        .font(.system(size: 37, weight: .bold, design: .rounded))
                        .foregroundStyle(BellTheme.ink)
                    Text("自分のPCやサーバーでBellTeamを動かし、このアプリから接続して使います。")
                        .foregroundStyle(BellTheme.muted)
                    if localServerDetected {
                        VStack(alignment: .leading, spacing: 10) {
                            Text("このMacで動いているBellTeamが見つかりました")
                                .font(.headline)
                                .foregroundStyle(BellTheme.ink)
                            Text(LocalServerProbe.defaultAddress)
                                .font(.subheadline)
                                .foregroundStyle(BellTheme.muted)
                            Button {
                                address = LocalServerProbe.defaultAddress
                                Task {
                                    do {
                                        errorText = nil
                                        try await store.setServerAddress(LocalServerProbe.defaultAddress)
                                    } catch { errorText = error.localizedDescription }
                                }
                            } label: {
                                HStack {
                                    Text("このMacのBellTeamに接続")
                                    Spacer()
                                    Image(systemName: "arrow.right")
                                }
                                .font(.system(size: 16, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 18)
                                .frame(height: 50)
                                .background(BellTheme.violet, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("server-local-connect")
                        }
                        .padding(20)
                        .bellCard()
                    }
                    Button { showingInstallationGuide = true } label: {
                        HStack(spacing: 16) {
                            Image(systemName: "shippingbox").font(.title2)
                            VStack(alignment: .leading, spacing: 6) {
                                Text("はじめて使う").font(.headline)
                                Text("AIにおまかせ、またはPCの3ステップで準備します").font(.subheadline).multilineTextAlignment(.leading)
                            }
                            Spacer()
                            Image(systemName: "chevron.right")
                        }
                        .foregroundStyle(BellTheme.ink)
                        .padding(20)
                        .bellCard()
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("server-installation-guide")
                    Text("サーバーを用意済みの方").font(.headline).padding(.top, 8)
                    Text(String(localized: "起動時に表示されたURL（同じPCなら http://localhost:18891、スマホや別PCなら http://192.168.x.x:18891 など）を入力します。外部接続にはHTTPSを使います。"))
                        .foregroundStyle(BellTheme.muted)
                    TextField("BellTeamの接続先URL", text: $address, prompt: BellTheme.prompt("BellTeamの接続先URL"))
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .padding(18)
                        .bellCard()
                        .accessibilityIdentifier("server-address")
                    Button("ペースト", systemImage: "doc.on.clipboard") {
                        if let text = UIPasteboard.general.string?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty { address = text }
                    }
                    .buttonStyle(.bordered).controlSize(.small)
                    .accessibilityIdentifier("server-address-paste")
                    if let errorText {
                        Text(errorText).font(.footnote).foregroundStyle(BellTheme.danger)
                    }
                }
                .padding(.horizontal, 30)
                .frame(maxWidth: 520)
                .padding(.vertical, 40)
                .frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            // The primary button rides above the keyboard: it was hidden behind it on iPhone (S7 F2).
            .safeAreaInset(edge: .bottom) {
                Button {
                    Task {
                        do {
                            errorText = nil
                            try await store.setServerAddress(address)
                        } catch { errorText = error.localizedDescription }
                    }
                } label: {
                    HStack {
                        Text("続ける")
                        Spacer()
                        Image(systemName: "arrow.right")
                    }
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 23)
                    .frame(height: 60)
                    .background(BellTheme.violet, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 30).padding(.vertical, 12).frame(maxWidth: 520).frame(maxWidth: .infinity)
                .background(.ultraThinMaterial)
            }
        }
        .sheet(isPresented: $showingInstallationGuide) { ServerInstallationGuide() }
        #if targetEnvironment(macCatalyst)
        .task {
            let detected = await LocalServerProbe.isReachable()
            if !Task.isCancelled { localServerDetected = detected }
        }
        #endif
    }
}

struct LoginView: View {
    @EnvironmentObject private var store: AppStore
    @State private var showingLogin = false

    var body: some View {
        ZStack {
            BellBackground()
            VStack(spacing: 0) {
                Spacer()
                ZStack {
                    Circle()
                        .fill(BellTheme.violet.opacity(0.16))
                        .frame(width: 290, height: 290)
                        .blur(radius: 45)
                    Image("BellAppIcon")
                        .resizable()
                        .scaledToFill()
                        .frame(width: 182, height: 182)
                        .clipShape(RoundedRectangle(cornerRadius: 51, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 51, style: .continuous).strokeBorder(.white, lineWidth: 3))
                        .shadow(color: BellTheme.violet.opacity(0.22), radius: 30, y: 17)
                }
                .padding(.bottom, 42)
                Text("BellTeam")
                    .font(.system(size: 48, weight: .bold, design: .rounded))
                    .tracking(-2.5)
                    .foregroundStyle(BellTheme.ink)
                Text("いつでも、あなたのチームと。")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(BellTheme.muted)
                    .padding(.top, 12)
                Spacer()
                Button {
                    showingLogin = true
                } label: {
                    HStack {
                        Image(systemName: "lock.shield.fill")
                        Text("ログインして始める")
                        Spacer()
                        Image(systemName: "arrow.right")
                    }
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(.white)
                    .padding(.horizontal, 23)
                    .frame(height: 60)
                    .background(BellTheme.violet, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                    .shadow(color: BellTheme.violet.opacity(0.22), radius: 16, y: 8)
                }
                .buttonStyle(.plain)
                Text("Cloudflare Accessで安全に接続します")
                    .font(.caption)
                    .foregroundStyle(BellTheme.muted)
                    .padding(.top, 18)
                    .padding(.bottom, 25)
            }
            .padding(.horizontal, 30)
            #if targetEnvironment(macCatalyst)
            .frame(maxWidth: 520)
            .padding(.vertical, 40)
            #endif
        }
        .onAppear {
            if store.openLoginAutomatically {
                store.openLoginAutomatically = false
                showingLogin = true
            }
        }
        .sheet(isPresented: $showingLogin) {
            NavigationStack {
                CloudflareLoginView()
                    .navigationTitle("ログイン")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .topBarTrailing) {
                            Button("閉じる") { showingLogin = false }
                        }
                    }
            }
        }
    }
}

private struct CloudflareLoginView: UIViewRepresentable {
    @EnvironmentObject private var store: AppStore

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store.webDataStore
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        if let baseURL = store.serverURL {
            view.load(URLRequest(url: baseURL.appending(path: "api/session")))
        }
        return view
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator(store: store) }

    final class Coordinator: NSObject, WKNavigationDelegate {
        let store: AppStore
        init(store: AppStore) { self.store = store }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            Task { await store.completeWebLogin() }
        }
    }
}
