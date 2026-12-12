import CryptoKit
import Foundation
import Security

/// The extension's own enrollment: the Ed25519 device key (never leaves this keychain item) and what the operator entered once.
/// Rai's contract: device id is the opaque id Sakura registered; the pin is F26's Ed25519 public key; the registered device_key is the SPKI PEM below.
enum DirectEntryEnrollment {
    struct Record: Codable, Equatable {
        var deviceID: String
        /// Base64 of F26's raw 32-byte Ed25519 public key (direct-entry-server.pem).
        var serverPin: String
        /// Private ingress URL (wss://host/api/auth-mediation/provider).
        var providerURL: String
    }

    enum Failure: Error { case keychain(OSStatus), invalid }

    private static func query(_ account: String) -> [String: Any] {
        var query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                                    kSecAttrService as String: "dev.kitepon.bellteam.directentry", kSecAttrAccount as String: account]
        #if targetEnvironment(macCatalyst)
        query[kSecUseDataProtectionKeychain as String] = true
        #endif
        return query
    }

    private static func read(_ account: String) throws -> Data? {
        var request = query(account); request[kSecReturnData as String] = true; request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure.keychain(status) }
        return data
    }

    private static func write(_ account: String, _ data: Data) throws {
        let removed = SecItemDelete(query(account) as CFDictionary)
        guard removed == errSecSuccess || removed == errSecItemNotFound else { throw Failure.keychain(removed) }
        var add = query(account); add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        guard status == errSecSuccess else { throw Failure.keychain(status) }
    }

    /// Created on first use and kept; enrolling again never replaces it, so a registered device_key stays valid.
    static func deviceKey() throws -> Curve25519.Signing.PrivateKey {
        if let seed = try read("device-key") { return try Curve25519.Signing.PrivateKey(rawRepresentation: seed) }
        let key = Curve25519.Signing.PrivateKey()
        try write("device-key", key.rawRepresentation)
        return key
    }

    static func load() throws -> Record? { try read("record").map { try JSONDecoder().decode(Record.self, from: $0) } }

    static func save(_ record: Record) throws {
        guard record.deviceID.range(of: "^[a-z0-9._-]{1,64}$", options: .regularExpression) != nil,
              let pin = Data(base64Encoded: record.serverPin), pin.count == 32,
              let url = URLComponents(string: record.providerURL), url.scheme == "wss", url.host?.isEmpty == false,
              url.query == nil, url.user == nil, url.password == nil else { throw Failure.invalid }
        try write("record", try JSONEncoder().encode(record))
    }
}
