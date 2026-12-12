import CryptoKit
import Foundation

// Drives DirectEntryClient against the real Node F26 server (server.mjs). Exit 1 on the first mismatch.
func fail(_ message: String) -> Never { FileHandle.standardError.write(Data(("FAIL " + message + "\n").utf8)); exit(1) }

func run(_ name: String, services: [DirectEntryService], pin: Bool = true, expectList: Bool, expectSeat: String) throws {
    let node = Process(), input = Pipe(), output = Pipe()
    node.executableURL = URL(fileURLWithPath: "/usr/bin/env"); node.arguments = ["node", CommandLine.arguments[1] + "/scripts/apple-direct-entry-interop/server.mjs"]
    node.currentDirectoryURL = URL(fileURLWithPath: CommandLine.arguments[1])
    node.standardInput = input; node.standardOutput = output; try node.run()
    var buffer = Data()
    func line() -> (String, String) {
        while true {
            if let i = buffer.firstIndex(of: 10) { let text = String(decoding: buffer[..<i], as: UTF8.self); buffer = Data(buffer[(i + 1)...])
                let parts = text.split(separator: " ", maxSplits: 1).map(String.init); return (parts[0], parts.count > 1 ? parts[1] : "") }
            let more = output.fileHandleForReading.availableData; if more.isEmpty { fail(name + ": server closed") }; buffer += more
        }
    }
    func send(_ frame: Data) { input.fileHandleForWriting.write(Data(("frame " + frame.base64EncodedString() + "\n").utf8)) }
    let setup = try JSONSerialization.jsonObject(with: Data(line().1.utf8)) as! [String: String]
    let deviceKey = try Curve25519.Signing.PrivateKey(rawRepresentation: Data(base64Encoded: setup["deviceSeed"]!)!)
    if DirectEntryClient.publicKeyPEM(deviceKey.publicKey) != setup["devicePem"] { fail(name + ": device PEM differs from Node's SPKI export") }
    let serverKey = pin ? try Curve25519.Signing.PublicKey(rawRepresentation: Data(base64Encoded: setup["serverPub"]!)!) : Curve25519.Signing.PrivateKey().publicKey
    let client = DirectEntryClient(device: "mac-1", deviceKey: deviceKey, serverKey: serverKey, services: services)
    let (kind, hello) = line(); if kind != "frame" { fail(name + ": expected hello") }
    do { send(try client.hello(Data(base64Encoded: hello)!)) } catch DirectEntryError.serverPin { node.terminate(); if pin { fail(name + ": pin rejected the real server") }; print("ok", name); return }
    if !pin { fail(name + ": a wrong pin was accepted") }
    var seat = ""
    while seat.isEmpty {
        let (kind, value) = line()
        if kind == "seat" { seat = value.trimmingCharacters(in: CharacterSet(charactersIn: "\"")) } else if kind == "frame" {
            let message = try client.open(Data(base64Encoded: value)!)
            switch message["t"] as? String {
            case "list": if !expectList || message["label"] as? String != "QA account" { fail(name + ": unexpected list") }
                send(try client.seal(["t": "select", "challenge": message["challenge"] as! String]))
            case "credential": if message["password"] as? String != setup["secret"] || message["user"] as? String != "qa@example.test" { fail(name + ": wrong credential") }
            default: fail(name + ": unexpected frame")
            }
        }
    }
    if seat != expectSeat { fail(name + ": seat " + seat + ", expected " + expectSeat) }
    print("ok", name)
}

let good = [DirectEntryService(isURL: true, identifier: "https://example.test/login")]
do {
    try run("select and release", services: good, expectList: true, expectSeat: "indeterminate")
    try run("wrong origin", services: [DirectEntryService(isURL: true, identifier: "https://example.test.evil.test/")], expectList: false, expectSeat: "target_mismatch")
    try run("domain only", services: [DirectEntryService(isURL: false, identifier: "example.test")], expectList: false, expectSeat: "unavailable")
    try run("wrong server pin", services: good, pin: false, expectList: false, expectSeat: "")
    for (identifier, expected) in [("https://example.test:443/a", "https://example.test"), ("https://Example.TEST:8443/", "https://example.test:8443"), ("http://example.test/", nil), ("https://u:p@example.test/", nil)] as [(String, String?)] {
        if directEntryOrigin([DirectEntryService(isURL: true, identifier: identifier)]) != expected { fail("origin " + identifier) }
    }
    print("ok origins")
} catch { fail("\(error)") }
