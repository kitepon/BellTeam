import Foundation
import Network
import XCTest
@testable import BellBot

/// A server that answers the first request of a connection and then goes silent on it, like a client leg cut upstream of the app.
final class DeadConnectionTests: XCTestCase {
    func testGETOnReusedDeadConnectionFailsAtItsTimeoutAndRetriesOnANewConnection() async throws {
        let listener = try NWListener(using: .tcp, on: .any)
        let queue = DispatchQueue(label: "dead-connection")
        let served = Counter()
        listener.newConnectionHandler = { connection in
            connection.start(queue: queue)
            var requests = 0
            func receive() {
                connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, _, error in
                    guard data != nil, error == nil else { return }
                    requests += 1
                    if requests == 1 {
                        served.increment()
                        let body = "{}"
                        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n"
                        connection.send(content: Data((head + body).utf8), completion: .contentProcessed { _ in })
                    }
                    receive()
                }
            }
            receive()
        }
        let ready = expectation(description: "listening")
        listener.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }
        listener.start(queue: queue)
        await fulfillment(of: [ready], timeout: 5)
        defer { listener.cancel() }
        let port = try XCTUnwrap(listener.port?.rawValue)
        let api = BellAPI(baseURL: URL(string: "http://127.0.0.1:\(port)"), session: URLSession(configuration: .ephemeral))

        let _: [String: String] = try await api.get("/api/rooms/r/messages", timeout: 2)
        let started = Date()
        let _: [String: String] = try await api.get("/api/rooms/r/messages", timeout: 2)
        let elapsed = Date().timeIntervalSince(started)
        XCTAssertEqual(served.value, 2, "the second read must come back on a new connection")
        XCTAssertLessThan(elapsed, 4.5, "one 2 s timeout plus the retry, never the 60 s default")
    }

    /// The 12-13 16:58 case (52b5ec54): after a server swap the pool holds several dead idle connections; the retry must not land on another one.
    func testRetryAfterADeadReusedConnectionNeverPicksAnotherPooledDeadOne() async throws {
        let listener = try NWListener(using: .tcp, on: .any)
        let queue = DispatchQueue(label: "dead-pool")
        listener.newConnectionHandler = { connection in
            connection.start(queue: queue)
            var requests = 0
            func receive() {
                connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, _, error in
                    guard data != nil, error == nil else { return }
                    requests += 1
                    if requests == 1 {
                        let body = "{}"
                        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n"
                        connection.send(content: Data((head + body).utf8), completion: .contentProcessed { _ in })
                    }
                    receive()
                }
            }
            receive()
        }
        let ready = expectation(description: "listening")
        listener.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }
        listener.start(queue: queue)
        await fulfillment(of: [ready], timeout: 5)
        defer { listener.cancel() }
        let port = try XCTUnwrap(listener.port?.rawValue)
        let api = BellAPI(baseURL: URL(string: "http://127.0.0.1:\(port)"), session: URLSession(configuration: .ephemeral))

        // Three parallel reads leave three idle connections, each already used once (each goes silent from now on).
        try await withThrowingTaskGroup(of: Void.self) { group in
            for _ in 0..<3 { group.addTask { let _: [String: String] = try await api.get("/api/rooms/r/messages", timeout: 2) } }
            try await group.waitForAll()
        }
        let _: [String: String] = try await api.get("/api/rooms/r/messages", timeout: 2)
    }

    /// eaab32ef: a write is never resent, so it must not be put on a pooled connection that has gone silent.
    func testWritesNeverRideAPooledDeadConnection() async throws {
        let listener = try NWListener(using: .tcp, on: .any)
        let queue = DispatchQueue(label: "dead-writes")
        listener.newConnectionHandler = { connection in
            connection.start(queue: queue)
            var requests = 0
            func receive() {
                connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, _, error in
                    guard data != nil, error == nil else { return }
                    requests += 1
                    if requests == 1 {
                        let body = "{}"
                        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(body.utf8.count)\r\n\r\n"
                        connection.send(content: Data((head + body).utf8), completion: .contentProcessed { _ in })
                    }
                    receive()
                }
            }
            receive()
        }
        let ready = expectation(description: "listening")
        listener.stateUpdateHandler = { if case .ready = $0 { ready.fulfill() } }
        listener.start(queue: queue)
        await fulfillment(of: [ready], timeout: 5)
        defer { listener.cancel() }
        let port = try XCTUnwrap(listener.port?.rawValue)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 3
        let api = BellAPI(baseURL: URL(string: "http://127.0.0.1:\(port)"), session: URLSession(configuration: configuration))

        let _: [String: String] = try await api.get("/api/rooms/r/messages", timeout: 2)
        let _: [String: String] = try await api.post("/api/rooms/r/messages", body: ["message": "x"], timeout: 2)
        let _: [String: String] = try await api.put("/api/user-rules", body: ["rules": "x"])
        try await api.delete("/api/rooms/r")
    }
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    func increment() { lock.lock(); count += 1; lock.unlock() }
    var value: Int { lock.lock(); defer { lock.unlock() }; return count }
}
