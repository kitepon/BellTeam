import AuthenticationServices
import CryptoKit
import Foundation

/// One extension invocation = one private WSS session (autofill-provider.md "Extension ↔ F26"). No reconnect, retry or replay.
final class DirectEntrySession {
    enum Outcome { case credential(user: String, password: String), cancelled }
    enum Failure: Error { case notEnrolled, transport, protocolViolation }

    private let socket: URLSessionWebSocketTask
    private let client: DirectEntryClient
    private var challenge: String?

    /// The WSS request carries no query, cookies or seat credentials: a bare URLRequest on an ephemeral session.
    init(record: DirectEntryEnrollment.Record, services: [ASCredentialServiceIdentifier]) throws {
        guard let url = URL(string: record.providerURL), let pin = Data(base64Encoded: record.serverPin) else { throw Failure.notEnrolled }
        let session = URLSession(configuration: .ephemeral)
        socket = session.webSocketTask(with: URLRequest(url: url))
        client = DirectEntryClient(device: record.deviceID, deviceKey: try DirectEntryEnrollment.deviceKey(),
                                   serverKey: try Curve25519.Signing.PublicKey(rawRepresentation: pin),
                                   services: services.map { DirectEntryService(isURL: $0.type == .URL, identifier: $0.identifier) })
    }

    private func receive() async throws -> Data {
        switch try await socket.receive() {
        case .data(let data): return data
        case .string(let text): return Data(text.utf8)
        @unknown default: throw Failure.transport
        }
    }

    /// Connects, pins the server, proves the device key and returns the nonsecret label of the one pending request.
    func list() async throws -> String {
        socket.resume()
        try await socket.send(.data(client.hello(try await receive())))
        let message = try client.open(try await receive())
        guard message["t"] as? String == "list", let label = message["label"] as? String, let challenge = message["challenge"] as? String else { throw Failure.protocolViolation }
        self.challenge = challenge
        return label
    }

    /// Explicit selection answers the single-use challenge; the credential comes back inside the encrypted session.
    func select() async throws -> Outcome {
        guard let challenge else { throw Failure.protocolViolation }
        try await socket.send(.data(client.seal(["t": "select", "challenge": challenge])))
        let message = try client.open(try await receive())
        guard message["t"] as? String == "credential", let user = message["user"] as? String, let password = message["password"] as? String else { throw Failure.protocolViolation }
        return .credential(user: user, password: password)
    }

    /// Challenge, consent or MFA: stop and hand the surface back to the operator.
    func human() async {
        if let frame = try? client.seal(["t": "human"]) { try? await socket.send(.data(frame)) }
        close()
    }

    func close() { socket.cancel(with: .goingAway, reason: nil) }
}
