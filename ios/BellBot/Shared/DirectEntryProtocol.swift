import CryptoKit
import Foundation

/// F26 provider-side wire protocol (docs/architecture/modules/apple/autofill-provider.md).
/// Mirrors createProviderClient in src/auth-mediation/direct-entry.mjs frame for frame; scripts/apple-direct-entry-interop.sh drives it against the real server.
enum DirectEntryError: Error, Equatable { case frame, serverPin }

struct DirectEntryService: Equatable {
    let isURL: Bool
    let identifier: String
}

/// Exact HTTPS origin from Apple URL service identifiers: one unambiguous origin or nil. Domain-only identifiers prove nothing.
/// shortcut: non-ASCII hosts are skipped (no punycode), so an internationalised origin stays unavailable; upgrade when a registered target needs one.
func directEntryOrigin(_ services: [DirectEntryService]) -> String? {
    guard !services.isEmpty, services.count <= 16 else { return nil }
    var origins = Set<String>()
    for service in services where service.isURL && service.identifier.utf8.count <= 2048 {
        guard let parts = URLComponents(string: service.identifier), parts.scheme?.lowercased() == "https",
              parts.user == nil, parts.password == nil, let host = parts.host?.lowercased(), !host.isEmpty,
              host.allSatisfy({ $0.isASCII }) else { continue }
        origins.insert("https://" + host + ((parts.port ?? 443) == 443 ? "" : ":\(parts.port!)"))
    }
    return origins.count == 1 ? origins.first : nil
}

final class DirectEntryClient {
    private static let label = "bt-f26-v1"
    private let device: String, deviceKey: Curve25519.Signing.PrivateKey
    private let serverKey: Curve25519.Signing.PublicKey, services: [DirectEntryService]
    private let ephemeral: Curve25519.KeyAgreement.PrivateKey
    private var c2s: SymmetricKey?, s2c: SymmetricKey?
    private var inCount: UInt64 = 0, outCount: UInt64 = 0

    init(device: String, deviceKey: Curve25519.Signing.PrivateKey, serverKey: Curve25519.Signing.PublicKey,
         services: [DirectEntryService], ephemeral: Curve25519.KeyAgreement.PrivateKey = .init()) {
        self.device = device; self.deviceKey = deviceKey; self.serverKey = serverKey
        self.services = services; self.ephemeral = ephemeral
    }

    /// SPKI PEM of the device key, the form the server registration stores as device_key.
    static func publicKeyPEM(_ key: Curve25519.Signing.PublicKey) -> String {
        let der = Data([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00]) + key.rawRepresentation
        return "-----BEGIN PUBLIC KEY-----\n" + der.base64EncodedString() + "\n-----END PUBLIC KEY-----\n"
    }

    /// Verifies the pinned server's hello and returns the proof frame. A wrong pin throws before any key is derived.
    func hello(_ frame: Data) throws -> Data {
        guard let m = try JSONSerialization.jsonObject(with: frame) as? [String: Any], m["t"] as? String == "hello",
              let eph = m["eph"] as? String, let nonce = m["nonce"] as? String, let sig = m["sig"] as? String,
              let serverEph = Data(base64Encoded: eph), let salt = Data(base64Encoded: nonce), let signature = Data(base64Encoded: sig),
              serverEph.count == 32 else { throw DirectEntryError.frame }
        guard serverKey.isValidSignature(signature, for: try Self.json([Self.label, "server", eph, nonce])) else { throw DirectEntryError.serverPin }
        let shared = try ephemeral.sharedSecretFromKeyAgreement(with: .init(rawRepresentation: serverEph))
        let okm = shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: salt, sharedInfo: Data(Self.label.utf8), outputByteCount: 64)
        let bytes = okm.withUnsafeBytes { Data($0) }
        c2s = SymmetricKey(data: bytes.prefix(32)); s2c = SymmetricKey(data: bytes.suffix(32))
        let clientEph = ephemeral.publicKey.rawRepresentation.base64EncodedString()
        let origin: Any = directEntryOrigin(services) ?? NSNull()
        let signed = try deviceKey.signature(for: Self.json([Self.label, eph, clientEph, nonce, device, origin]))
        return try Self.json(["t": "proof", "eph": clientEph, "device": device,
                              "services": services.map { ["type": $0.isURL ? "url" : "domain", "identifier": $0.identifier] },
                              "sig": signed.base64EncodedString()])
    }

    func open(_ frame: Data) throws -> [String: Any] {
        guard let key = s2c, frame.count >= 17, frame.count <= 16384 else { throw DirectEntryError.frame }
        let box = try AES.GCM.SealedBox(nonce: Self.iv(inCount), ciphertext: frame.dropLast(16), tag: frame.suffix(16))
        inCount += 1
        guard let plain = try? AES.GCM.open(box, using: key, authenticating: Data("s2c".utf8)),
              let value = try? JSONSerialization.jsonObject(with: plain) as? [String: Any] else { throw DirectEntryError.frame }
        return value
    }

    func seal(_ value: [String: Any]) throws -> Data {
        guard let key = c2s else { throw DirectEntryError.frame }
        let box = try AES.GCM.seal(Self.json(value), using: key, nonce: Self.iv(outCount), authenticating: Data("c2s".utf8))
        outCount += 1
        return box.ciphertext + box.tag
    }

    private static func iv(_ counter: UInt64) throws -> AES.GCM.Nonce {
        try AES.GCM.Nonce(data: Data(count: 4) + withUnsafeBytes(of: counter.bigEndian) { Data($0) })
    }

    /// Same bytes as JSON.stringify for strings, arrays and objects of strings: no spaces, no escaped slashes.
    private static func json(_ value: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: value, options: [.withoutEscapingSlashes])
    }
}
