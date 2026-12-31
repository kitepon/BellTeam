#if DEBUG
import SwiftUI

extension AppStore {
    func preparePreview() {
        let arguments = ProcessInfo.processInfo.arguments
        api.baseURL = nil
        if let index = arguments.firstIndex(of: "-bellbot-preview-server"), arguments.indices.contains(index + 1) {
            api.baseURL = URL(string: arguments[index + 1])
        }
        PreviewFixtureRelay.startIfRequested(arguments: arguments, fixture: api.baseURL)
        api.diagnostics.configure(serverURL: api.baseURL)
        let source = """
        {
          "bots": [
            {"id":"bot-one","name":"ユキ","displayName":"ユキ","harness":"claude","model":"opus","reasoningEffort":"high","fastMode":true,"configurationLocked":false,"color":"indigo","profileText":"","personality":"","speechStyle":"","position":"","role":"相談と実務","avatar":"","online":true,"currentWork":{"state":"working","summary":null,"summaryStatus":"missing"},"recent":{"id":"m1","kind":"message","direction":"incoming","at":"2026-09-26T00:12:00Z","message":"今朝の準備ができました。確認していただけますか？"}},
            {"id":"bot-two","name":"ハル","displayName":"ハル","harness":"codex","model":"","reasoningEffort":"","fastMode":false,"color":"violet","profileText":"","personality":"","speechStyle":"","position":"","role":"","avatar":"","online":true,"recent":{"id":"m2","kind":"message","direction":"incoming","at":"2026-09-25T23:54:00Z","message":"おかえりなさい。今日も一緒に進めましょう。"}},
            {"id":"bot-three","name":"ナギ","displayName":"ナギ","harness":"grok","model":"","reasoningEffort":"","fastMode":false,"color":"rose","profileText":"","personality":"","speechStyle":"","position":"","role":"","avatar":"","online":false,"recent":{"id":"m3","kind":"message","direction":"outgoing","at":"2026-09-24T08:30:00Z","message":"資料をお願い"}}
          ],
          "rooms": [
            {"id":"planning","name":"計画室","purpose":"今日の仕事を一緒に進める","memberIds":["bot-one","bot-three"],"avatar":"","recent":{"id":"r1","kind":"message","at":"2026-09-26T00:04:00Z","message":"明日の予定を整理しました。","sender":{"id":"bot-three","name":"ナギ"}}},
            {"id":"ideas","name":"アイデア室","purpose":"アイデアを形にする","memberIds":["bot-two","bot-three"],"avatar":"","recent":{"id":"r2","kind":"message","at":"2026-09-25T06:00:00Z","message":"新しい案を見てみよう。","sender":{"id":"bot-two","name":"ハル"}}}
          ],
          "owner": {"name":"利用者","profile":"","avatar":"","xUrl":"","githubUrl":"","links":[]}
        }
        """
        struct Fixture: Decodable {
            let bots: [Bot]
            let rooms: [Room]
            let owner: Owner
        }
        let fixture = try! JSONDecoder().decode(Fixture.self, from: Data(source.utf8))
        bots = fixture.bots
        if arguments.contains("-bellbot-preview-profile-terminal"),
           let picture = UIImage(named: "BellPortrait"),
           let rendered = AvatarImage.dataURL(from: picture, zoom: 1, offset: .zero) {
            bots[0].avatar = rendered
            bots[0].avatarVersion = "profile-small-v1"
            bots[0].avatarLargeVersion = "profile-large-v1"
        }
        // Member DTO with the members C1 fields (a BellTeam that has the terminals registry); without it, the older body.
        if arguments.contains("-bellbot-preview-terminals") {
            for index in bots.indices { bots[index].terminalId = ""; bots[index].projectRoot = "" }
            bots[0].terminalId = "owner-macbook"
            bots[0].projectRoot = "/Users/alice/work/app"
        }
        // Seat launch notice on the first member: `action` (code + a next step) or `code` (no action).
        if let index = arguments.firstIndex(of: "-bellbot-preview-seat-launch"), arguments.indices.contains(index + 1) {
            let action = arguments[index + 1] == "action"
                ? "Macの「システム設定 > 一般 > 共有」で「リモートログイン」をオンにしてください" : nil
            bots[0].seatLaunch = SeatLaunch(code: "TARGET_MISMATCH", action: action, terminalId: "owner-macbook", at: "2026-11-10T02:00:00Z")
        }
        // Configuration application record on the first member: `-bellbot-preview-configuration pending | accepted | failed`.
        if let index = arguments.firstIndex(of: "-bellbot-preview-configuration"), arguments.indices.contains(index + 1) {
            let state = arguments[index + 1]
            bots[0].configurationApplication = ConfigurationApplication(state: state, message: state == "failed"
                ? "設定変更は反映されませんでした。席が応答しませんでした。保存した設定は、次に席を起こし直した時に使います。" : nil)
        }
        // 工程表の試料（test/helpers/lattice-ui-server.mjs）の担当を名簿に入れる。
        if arguments.contains("-bellbot-preview-lattice") {
            let members = [("bot-trony", "トロニー", "indigo"), ("bot-molly", "モリー", "mint"), ("bot-kiro", "キロ", "sky"),
                           ("bot-admi", "アドミ", "amber"), ("bot-rapi", "ラピ", "rose"), ("bot-flora", "フローラ", "violet")]
            bots = members.map { id, name, color in
                Bot(id: id, name: name, displayName: name, harness: "claude", model: "", reasoningEffort: "", fastMode: false, color: color,
                    profileText: "", personality: "", speechStyle: "", position: "", role: "", avatar: "", online: true, recent: nil)
            }
        }
        rooms = fixture.rooms
        owner = fixture.owner
        phase = .ready
        if arguments.contains("-bellbot-preview-attachment") {
            let picture = UIGraphicsImageRenderer(size: CGSize(width: 16, height: 16)).image { context in
                UIColor.systemBlue.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 16, height: 16))
            }
            if let data = picture.pngData(), let image = PendingImage(data: data) {
                draft(for: .bot("bot-one")).attachments = [image]
            }
        }
        if arguments.contains("-bellbot-preview-settings") { try! prepareSettingsPreview() }
        // `-bellbot-preview-ai-language <id|none>`: the server has the "language AIs speak" setting (none = not set).
        if let index = arguments.firstIndex(of: "-bellbot-preview-ai-language"), arguments.indices.contains(index + 1) {
            owner?.language = arguments[index + 1] == "none" ? "" : arguments[index + 1]
        }
        if arguments.contains("-bellbot-preview-approval-parent") { localAccount.setPreviewApproval(.parent) }
        // 相関図を直接開く（iPhone/iPadはタブ、Macは窓をDesktopWorkspaceViewが開く）。
        if arguments.contains("-bellbot-preview-work-graph") { selectedTab = 4 }
        // `-bellbot-preview-seat-approval [tui]`: a seat waiting on a tool approval (the list badge and the card on ユキ's screen); `tui` = no command text.
        if let index = arguments.firstIndex(of: "-bellbot-preview-seat-approval") {
            let tui = arguments.indices.contains(index + 1) && arguments[index + 1] == "tui"
            seatApprovals.setPreview(tui: tui)
            if arguments.contains("-bellbot-preview-open-chat") { chatPath = [.bot("bot-one")] }
        }
        if arguments.contains("-bellbot-preview-one-bubble") { chatPath = [.room("planning")] }
        if arguments.contains("-bellbot-preview-approvals-joining") { approvals.setPreviewJoining() }
        if arguments.contains("-bellbot-preview-approvals-live") { approvals.setPreviewJoining(.live) }
        if arguments.contains("-bellbot-preview-connection-error") {
            connectionError = "更新へ接続できません。再接続しています。"
        }
    }
}

enum PreviewMessages {
    static func items(for target: ChatTarget) -> [TimelineMessage] {
        if target == .bot("bot-one") { return items }
        if target == .bot("bot-three") { return questionItems }
        if target == .room("planning"), ProcessInfo.processInfo.arguments.contains("-bellbot-preview-one-bubble") { return oneBubbleItems }
        let text = target.isRoom ? "計画室専用の会話ログです。" : "ハル専用の会話ログです。\n\n" + richMarkdown
        var row: [String: Any] = ["id": "preview-\(target.id)", "kind": "message",
            "direction": "incoming", "at": "2026-09-26T00:13:00Z", "message": text,
            "delivery": "delivered"]
        if target == .room("planning"), ProcessInfo.processInfo.arguments.contains("-bellbot-preview-room-avatar") {
            row["sender"] = ["id": "bot-one", "name": "ユキ"]
        }
        return try! JSONDecoder().decode([TimelineMessage].self, from: JSONSerialization.data(withJSONObject: [row]))
    }

    static let richMarkdown = """
    ## 表示の確認

    **強調**と[資料](https://example.org)を読みやすく表示します。

    | 項目 | 状態 |
    | --- | --- |
    | 調査 | 完了 |
    | アプリの表示確認 | 進行中 |

    - 見出しと段落の余白
    - 長い項目も字下げを揃えて折り返します。

    > これは表示確認用のメモです。

    ```swift
    let status = "working"
    ```
    """

    private static func makeUpdatingItems(count: Int, idPrefix: String = "updating") -> [TimelineMessage] {
        let lengths = [1200, 40, 1050, 90, 12, 1240, 11, 600, 90, 9]
        let paragraph = "これは会話画面の更新とスクロールを確認するためのテスト文章です。\n\n"
        let rows: [[String: String]] = (0..<count).map { index in
            let length = lengths[index % lengths.count]
            return ["id": "\(idPrefix)-\(index)", "kind": "message",
             "direction": index.isMultiple(of: 2) ? "incoming" : "outgoing",
             "at": "2026-01-01T00:00:00Z",
             "message": String(String(repeating: paragraph, count: 40).prefix(length)),
             "delivery": "delivered"]
        }
        return try! JSONDecoder().decode([TimelineMessage].self, from: JSONSerialization.data(withJSONObject: rows))
    }

    static let updatingItems = makeUpdatingItems(count: 10)
    static let performanceItems = makeUpdatingItems(count: 100)

    static let statefulAdditions = makeUpdatingItems(count: 100, idPrefix: "stateful-new")

    static let statefulItems: [TimelineMessage] = {
        let source = """
        [{"id":"stateful-secret","kind":"secret_request","direction":"incoming","at":"2026-09-26T00:15:00Z","message":"試験用の秘密入力です。","secretRequest":{"id":"stateful-secret","botId":"bot-one","toolId":"fixture","label":"試験用キー","message":"試験用の秘密入力です。","status":"pending"}}]
        """
        let secret = try! JSONDecoder().decode([TimelineMessage].self, from: Data(source.utf8))
        return performanceItems + questionItems + secret
    }()

    static let questionItems: [TimelineMessage] = {
        let source = """
        [
          {"id":"q1","kind":"owner_question","direction":"incoming","at":"2026-09-26T00:14:00Z","message":"資料の公開範囲を決めてほしいです。","ownerQuestion":{"id":"q1","botId":"bot-three","question":"資料の公開範囲を決めてほしいです。","options":["チームだけ","全員に公開","社外の協力者にも、確認が終わった章から順に読めるようにして、未確認の章は伏せておく"],"allowOther":true,"status":"open"}}
        ]
        """
        return try! JSONDecoder().decode([TimelineMessage].self, from: Data(source.utf8))
    }()

    /// Folded room rows as the server's `foldRoomSend` returns them (conversation rooms.md 一回の送信は一行).
    static let oneBubbleItems: [TimelineMessage] = {
        let source = """
        [
          {"id":"bot-one:d1","kind":"message","direction":"outgoing","room_send":"send-1","at":"2026-09-26T00:11:00Z","message":"二人に送ります。","delivery":"delivered","bot":{"id":"bot-one","name":"ユキ、ハル"},"deliveries":[{"target":"bot-one","name":"ユキ","delivery":"delivered"},{"target":"bot-two","name":"ハル","delivery":"delivered"}]},
          {"id":"bot-one:d2","kind":"message","direction":"outgoing","room_send":"send-2","at":"2026-09-26T00:12:00Z","message":"四人以上に送ります。","delivery":"delivered","bot":{"id":"bot-one","name":"ユキ、ハル、ナギ、ソラ、ミナト"},"deliveries":[{"target":"bot-one","name":"ユキ","delivery":"delivered"},{"target":"bot-two","name":"ハル","delivery":"delivered"},{"target":"bot-three","name":"ナギ","delivery":"delivered"},{"target":"bot-four","name":"ソラ","delivery":"delivered"},{"target":"bot-five","name":"ミナト","delivery":"delivered"}]},
          {"id":"bot-one:d3","kind":"message","direction":"outgoing","room_send":"send-3","at":"2026-09-26T00:13:00Z","message":"一人に届かなかった送信です。","delivery":"failed","bot":{"id":"bot-one","name":"ユキ、ハル、ナギ"},"deliveries":[{"target":"bot-one","name":"ユキ","delivery":"delivered"},{"target":"bot-two","name":"ハル","delivery":"failed"},{"target":"bot-three","name":"ナギ","delivery":"delivered"}]},
          {"id":"bot-one:d4","kind":"message","direction":"outgoing","room_send":"send-4","at":"2026-09-26T00:14:00Z","message":"届いたか分からない相手がいます。","delivery":"unknown","bot":{"id":"bot-one","name":"ユキ、ハル、ナギ"},"deliveries":[{"target":"bot-one","name":"ユキ","delivery":"delivered"},{"target":"bot-two","name":"ハル","delivery":"unknown"},{"target":"bot-three","name":"ナギ","delivery":"stopped"}]},
          {"id":"bot-one:d5","kind":"message","direction":"outgoing","room_send":"send-5","at":"2026-09-26T00:15:00Z","message":"分身にも送ります。","delivery":"delivered","bot":{"id":"bot-one","name":"ユキ、ハル（分身2）"},"deliveries":[{"target":"bot-one","name":"ユキ","delivery":"delivered"},{"target":"bot-two#0123456789ab","name":"ハル","delivery":"delivered","to_seat":{"kind":"clone","clone_id":"0123456789ab","number":2}}]},
          {"id":"bot-one:d6","kind":"message","direction":"outgoing","room_send":"send-6","at":"2026-09-26T00:16:00Z","message":"この一斉送信への返信です。","reply_to":{"id":"bot-one:d1","available":true,"sender":{"id":"user","name":"利用者"},"text":"二人に送ります。"},"delivery":"delivered","bot":{"id":"bot-one","name":"ユキ、ナギ"},"deliveries":[{"target":"bot-one","name":"ユキ","delivery":"delivered"},{"target":"bot-three","name":"ナギ","delivery":"delivered"}]}
        ]
        """
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try! decoder.decode([TimelineMessage].self, from: Data(source.utf8))
    }()

    static let items: [TimelineMessage] = {
        let source = """
        [
          {"id":"p1","kind":"message","direction":"incoming","at":"2026-09-26T00:11:00Z","message":"おはようございます。今朝の準備を整えました。","delivery":"delivered"},
          {"id":"p2","kind":"message","direction":"outgoing","at":"2026-09-26T00:12:00Z","message":"ありがとう。今日の予定を教えて。","delivery":"delivered"},
          {"id":"p3","kind":"message","direction":"incoming","at":"2026-09-26T00:13:00Z","message":"午前は打ち合わせ、午後はBellTeamの確認です。[資料](https://example.org) と https://example.com を見てください。`/srv/bellteam/bots/bot-7b140b27/AGENTS.md` も開けます。","delivery":"delivered"}
        ]
        """
        return try! JSONDecoder().decode([TimelineMessage].self, from: Data(source.utf8))
    }()
}

struct PreviewNotificationControls: View {
    var body: some View {
        HStack {
            openButton("ハルの通知を開く", roomID: nil)
            openButton("計画室の通知を開く", roomID: "planning")
        }
        .font(.caption)
        .padding(8)
        .background(.regularMaterial)
    }

    private func openButton(_ title: String, roomID: String?) -> some View {
        Button(title) {
            var value = ["server": "https://bellteam.example", "kind": "reply", "botId": "bot-two"]
            value["roomId"] = roomID
            let route = BellNotificationRoute(userInfo: ["bellteam": value])!
            BellNotifications.shared.onOpen?(route)
        }
    }
}

/// `-bellbot-preview-snapshot <png path>`: writes the front window to a PNG after 4 s and quits, for screenshots where no screen capture is available (Mac Catalyst without display access).
enum PreviewSnapshot {
    @MainActor static func scheduleIfRequested() {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "-bellbot-preview-snapshot"), arguments.indices.contains(index + 1) else { return }
        let path = arguments[index + 1]
        Task { @MainActor in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
            if let window = scene?.windows.first(where: \.isKeyWindow) ?? scene?.windows.first {
                let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
                try? image.pngData()?.write(to: URL(fileURLWithPath: path))
            }
            exit(0)
        }
    }
}

struct PreviewAvatarCropView: View {
    @State private var source: AvatarCropSource? = AvatarCropSource(image: {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 320, height: 240))
        return renderer.image { context in
            UIColor.systemBlue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 160, height: 240))
            UIColor.systemGreen.setFill()
            context.fill(CGRect(x: 160, y: 0, width: 160, height: 240))
        }
    }())
    @State private var used = false

    var body: some View {
        Text(used ? "画像の調整が完了しました" : "アバター調整の確認")
            .sheet(item: $source) { value in
                AvatarCropEditor(image: value.image) { _ in used = true }
            }
    }
}
#endif
