import Combine
import Foundation
import UIKit
import UniformTypeIdentifiers

/// Room v2 composer recipient (rooms.md "部屋からの送信"): the default member, Jev's pick, everyone, or chosen members.
enum RoomSendMode: String, Equatable {
    case standard = "default", auto, all, member

    /// The request's `mode` and `targets`. The default is omitted (the server's default), and `member` with nobody picked falls back to it.
    static func request(_ mode: RoomSendMode, targets: Set<String>) -> (mode: String?, targets: [String]?) {
        switch mode {
        case .standard: (nil, nil)
        case .auto, .all: (mode.rawValue, nil)
        case .member: targets.isEmpty ? (nil, nil) : ("member", targets.sorted())
        }
    }
}

@MainActor
final class ConversationDraft: ObservableObject {
    // UIKit owns character-by-character edits. Publish only when the input's
    // visible state changes; external clears/restores still publish revision.
    private var storedText = ""
    var text: String {
        get { storedText }
        set { setTextExternally(newValue) }
    }
    private var emptyState = true
    private var textState = false
    var isEmpty: Bool { emptyState }
    var hasText: Bool { textState }
    @Published private(set) var textRevision = 0
    var attachments: [PendingImage] = []
    var files: [PendingFile] = []
    var selectedTargets: Set<String> = []
    var roomMode: RoomSendMode = .standard

    /// Set by 決裁箱's チャットを開く: the composer takes focus with the cursor at the end, once.
    var focusPending = false

    func quoteDecision(title: String, context: String) {
        text = ApprovalQuote.quoteIntoDraft(text, header: String(localized: "決裁箱「{title}」"), title: title, context: context)
        focusPending = true
        textRevision += 1
    }

    func setTextFromInput(_ value: String) {
        updateText(value, publishRevision: false)
    }

    func setTextExternally(_ value: String) {
        updateText(value, publishRevision: true)
    }

    func clear() {
        setTextExternally("")
        attachments = []
        files = []
        selectedTargets = []
        roomMode = .standard
    }

    private func updateText(_ value: String, publishRevision: Bool) {
        if publishRevision, storedText == value { return }
        storedText = value
        let nextIsEmpty = value.isEmpty
        let nextHasText = value.unicodeScalars.contains {
            !CharacterSet.whitespacesAndNewlines.contains($0)
        }
        let visibleStateChanged = emptyState != nextIsEmpty || textState != nextHasText
        emptyState = nextIsEmpty
        textState = nextHasText
        if publishRevision || visibleStateChanged { textRevision += 1 }
    }
}

/// 送信前の画像以外の添付。種類は問わず、そのままのバイト列を送る。大きさと枚数の上限はサーバーが決める。
struct PendingFile: Identifiable {
    let id = UUID()
    let name: String
    let mime: String
    let data: Data

    init(fileURL url: URL) throws {
        guard url.isFileURL else { throw BellAPIError.server(String(localized: "ファイルを選んでください。")) }
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        data = try Data(contentsOf: url)
        name = url.lastPathComponent
        mime = UTType(filenameExtension: url.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
    }
}

/// 送信前の添付画像。送信はJPEGにそろえる。
struct PendingImage: Identifiable {
    let id: UUID
    let data: Data
    let preview: UIImage

    init?(data: Data) {
        guard let image = UIImage(data: data), let jpeg = image.jpegData(compressionQuality: 0.85) else { return nil }
        id = UUID()
        self.data = jpeg
        preview = image
    }

    init(fileURL url: URL) throws {
        guard url.isFileURL else { throw BellAPIError.server(String(localized: "画像ファイルを選んでください。")) }
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        guard let image = PendingImage(data: try Data(contentsOf: url)) else {
            throw BellAPIError.server(String(localized: "画像ではないファイルは添付できません（\(url.lastPathComponent)）。"))
        }
        self = image
    }
}
