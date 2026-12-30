import SwiftUI
import WebKit
import XCTest
@testable import BellBot

/// Stage-4 r2 F94 / F97 (docs/architecture/modules/apple/conversation.md).
@MainActor
final class Stage4R2FixTests: XCTestCase {
    private final class Weak { weak var view: WKWebView?; init(_ view: WKWebView) { self.view = view } }

    private func webView(in view: UIView) -> WKWebView? {
        view as? WKWebView ?? view.subviews.lazy.compactMap { self.webView(in: $0) }.first
    }

    /// Opens and closes the real panel view ten times and returns how many web views survive.
    private func survivors(keep: Bool, closeWhileLoading: Bool = false) async throws -> Int {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [TicketProtocol.self]
        let api = BellAPI(baseURL: URL(string: "https://panel.test.invalid")!, session: URLSession(configuration: configuration))
        let store = AppStore(api: api, webDataStore: .nonPersistent())
        let window = UIWindow(windowScene: try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene))
        var seen: [Weak] = []
        defer { window.isHidden = true }
        for index in 0..<10 {
            try await { () async throws in
                let host = UIHostingController(rootView: WorkspacePanelView(botId: "b\(index)", path: nil, keep: keep).environmentObject(store))
                window.rootViewController = host
                window.makeKeyAndVisible()
                var found: WKWebView?
                for _ in 0..<500 where found == nil {
                    found = webView(in: host.view)
                    if found == nil { try await Task.sleep(for: .milliseconds(10)) }
                }
                seen.append(Weak(try XCTUnwrap(found)))
                if !closeWhileLoading { try await Task.sleep(for: .milliseconds(500)) }
                window.rootViewController = UIViewController()
            }()
            try await Task.sleep(for: .milliseconds(200))
        }
        try await Task.sleep(for: .seconds(2))
        let alive = seen.filter { $0.view != nil }.count
        print("F94 keep=\(keep) loading=\(closeWhileLoading): \(alive) of 10 WKWebViews alive")
        XCTContext.runActivity(named: "F94 keep=\(keep) loading=\(closeWhileLoading) alive=\(alive)") { _ in }
        store.panelCache.removeAll()
        return alive
    }

    func testClosedPanelsDoNotPileUp() async throws {
        let once = try await survivors(keep: false)
        let kept = try await survivors(keep: true)
        let loading = try await survivors(keep: true, closeWhileLoading: true)
        XCTAssertLessThanOrEqual(once, 2, "alive=\(once)")
        XCTAssertLessThanOrEqual(kept, 2, "alive=\(kept)")
        XCTAssertLessThanOrEqual(loading, 2, "alive=\(loading)")
    }

    /// F97: the work `present` repeats on every room update, over 1,000 rows.
    func testRoomUpdateSourcesStayCheap() throws {
        let decoder = JSONDecoder(); decoder.keyDecodingStrategy = .convertFromSnakeCase
        let body = String(repeating: "確認が終わりました。問題のある箇所からご説明します。", count: 8)
        let messages = try (0..<1000).map { index in
            try decoder.decode(TimelineMessage.self, from: Data(#"{"id":"m\#(index)","at":"2026-12-26T00:00:00Z","direction":"incoming","message":"\#(index) 行目\n\#(body)\n\#(body)"}"#.utf8))
        }
        let prepared = Set(messages.flatMap { $0.bodySources(isRoom: true) })
        // This thread's CPU time, so preemption does not count. A loaded Mac still runs it on slower cores (15 ms in a
        // Debug build at load 150), so the limit is about three of those: it catches per-row parsing or layout, not 2x.
        let times = (0..<20).map { _ -> Duration in
            let start = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
            XCTAssertTrue(Set(messages.flatMap { $0.bodySources(isRoom: true) }).subtracting(prepared).isEmpty)
            return .nanoseconds(clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID) - start)
        }.sorted()
        print("F97 1000 rows: CPU min \(times[0]), median \(times[10]), max \(times[19])")
        XCTAssertLessThan(times[0], .milliseconds(50), "median \(times[10]), max \(times[19])")
    }
}

private final class TicketProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "panel.test.invalid" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(#"{"openPath":"about:blank","open_path":"about:blank"}"#.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}
