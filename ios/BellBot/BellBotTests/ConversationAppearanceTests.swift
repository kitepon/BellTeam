import UIKit
import SwiftUI
import XCTest
@testable import BellBot

@MainActor
final class ConversationAppearanceTests: XCTestCase {
    func testParagraphDoesNotLeaveAnEmptyLineBelowItsSource() async throws {
        let source = "会話本文の描画で、末尾に追加された改行が空白として表示されないことを確かめます。段落の途中の折り返しと文字の大きさは保ちます。"
        let (window, view) = try await renderedMessage(source)
        defer { window.isHidden = true }
        let text = try XCTUnwrap(view.attributedText)
        let width: CGFloat = 340
        let fitted = view.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        var attributes = text.attributes(at: 0, effectiveRange: nil)
        let paragraph = try XCTUnwrap((attributes[.paragraphStyle] as? NSParagraphStyle)?.mutableCopy() as? NSMutableParagraphStyle)
        paragraph.paragraphSpacing = 0
        attributes[.paragraphStyle] = paragraph
        let reference = UITextView()
        reference.isScrollEnabled = false
        reference.textContainerInset = .zero
        reference.textContainer.lineFragmentPadding = 0
        reference.attributedText = NSAttributedString(string: source, attributes: attributes)
        let expected = reference.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
        print("本文の末尾空白: \(source.count - source.trimmingCharacters(in: .whitespacesAndNewlines).count)、描画末尾: \(String(reflecting: text.string.suffix(4)))、本文高: \(fitted.height)、空白を持たない同じ字体の高さ: \(expected.height)")
        XCTAssertEqual(text.string, source)
        XCTAssertEqual(fitted.height, expected.height, accuracy: 0.5, "本文の下に空の行や最終段落の余白を置かない")
    }

    func testLastParagraphKeepsSpacingBetweenParagraphs() async throws {
        let (window, view) = try await renderedMessage("一つ目の段落。\n\n二つ目の段落。")
        defer { window.isHidden = true }
        let text = try XCTUnwrap(view.attributedText)
        XCTAssertEqual(text.string, "一つ目の段落。\n二つ目の段落。")
        let first = try XCTUnwrap(text.attribute(.paragraphStyle, at: 0, effectiveRange: nil) as? NSParagraphStyle)
        let last = try XCTUnwrap(text.attribute(.paragraphStyle, at: text.length - 1, effectiveRange: nil) as? NSParagraphStyle)
        XCTAssertEqual(first.paragraphSpacing, 16)
        XCTAssertEqual(last.paragraphSpacing, 0)
    }

    func testCodeBlockKeepsItsPaddingAndSmallFinalTerminator() async throws {
        let (window, view) = try await renderedMessage("```swift\nlet value = 1\n```")
        defer { window.isHidden = true }
        let text = try XCTUnwrap(view.attributedText)
        XCTAssertTrue(text.string.contains("let value = 1"))
        let tail = try XCTUnwrap(text.attribute(.paragraphStyle, at: text.length - 1, effectiveRange: nil) as? NSParagraphStyle)
        XCTAssertEqual(tail.minimumLineHeight, 1)
        XCTAssertEqual(tail.maximumLineHeight, 1)
        var paddingLines = 0
        text.enumerateAttribute(.paragraphStyle, in: NSRange(location: 0, length: text.length)) { value, range, _ in
            if let style = value as? NSParagraphStyle,
               style.minimumLineHeight == 12, style.maximumLineHeight == 12 {
                paddingLines += range.length
            }
        }
        XCTAssertGreaterThanOrEqual(paddingLines, 2)
    }

    func testTimelineDecodesAllImageURLsForDirectAndRoomMessages() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        for identity in ["\"direction\":\"outgoing\"", "\"sender\":{\"id\":\"user\",\"name\":\"利用者\"}"] {
            let source = """
            {"id":"two-images","at":"2026-10-01T00:00:00Z",\(identity),"image":true,"image_count":2,"image_url":"/first.jpg","image_urls":["/first.jpg","/second.jpg"]}
            """
            let message = try decoder.decode(TimelineMessage.self, from: Data(source.utf8))
            XCTAssertTrue(message.isOutgoing)
            XCTAssertEqual(message.imageCount, 2)
            XCTAssertEqual(message.displayedImageURLs, ["/first.jpg", "/second.jpg"])
        }
    }

    func testLegacyImageURLAndUnsavedImagesKeepTheirRepresentation() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let legacy = try decoder.decode(TimelineMessage.self, from: Data("""
        {"id":"legacy","at":"2026-10-01T00:00:00Z","image":true,"image_url":"/legacy.jpg"}
        """.utf8))
        XCTAssertEqual(legacy.displayedImageURLs, ["/legacy.jpg"])
        let unsaved = try decoder.decode(TimelineMessage.self, from: Data("""
        {"id":"unsaved","at":"2026-10-01T00:00:00Z","image":true,"image_count":2}
        """.utf8))
        XCTAssertTrue(unsaved.displayedImageURLs.isEmpty)
        XCTAssertEqual(unsaved.imageCount, 2)
    }

    func testForkSeatDecodesLeniently() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        func row(_ extra: String) throws -> TimelineMessage {
            try decoder.decode(TimelineMessage.self, from: Data("""
            {"id":"r","at":"2026-11-10T00:00:00Z","message":"本文"\(extra)}
            """.utf8))
        }
        // The label shows only for kind "fork"; the relay row also carries in_reply_to, which is ignored.
        XCTAssertTrue(try row(#","seat":{"kind":"fork","fork_id":"f1"}"#).isFork)
        XCTAssertTrue(try row(#","seat":{"kind":"fork","fork_id":"f1"},"in_reply_to":"m1""#).isFork)
        XCTAssertTrue(try row(#","seat":{"kind":"fork"}"#).isFork)
        // Old bodies and the main seat: no key, null, or another kind. Wrong types never break decoding.
        for extra in ["", #","seat":null"#, #","seat":{"kind":"main"}"#, #","seat":{"kind":"future","fork_id":"f1"}"#,
                      #","seat":{}"#, #","seat":{"kind":7}"#, #","seat":"fork""#, #","seat":42"#, #","seat":["fork"]"#] {
            let message = try row(extra)
            XCTAssertFalse(message.isFork, extra)
            XCTAssertEqual(message.message, "本文", extra)
        }
    }

    func testDeliveryTrackingShowsAcceptedCompletionUnknownOnlyForTheExactTuple() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        func decode(_ body: String) throws -> TimelineMessage {
            try decoder.decode(TimelineMessage.self, from: Data("""
            {"id":"r","at":"2026-11-02T00:00:00Z","kind":"message","direction":"outgoing","message":"m",\(body)}
            """.utf8))
        }
        let tuple = #"{"schema":"bellteam.delivery-tracking.v1","admission":"accepted","completion":"unknown"}"#
        // Direct: failed + exact tuple is neutral; failed without it, with a malformed or unknown tuple, stays failed.
        let direct = try decode(#""delivery":"failed","deliveryTracking":\#(tuple)"#)
        XCTAssertEqual(direct.status, "failed")
        XCTAssertTrue(direct.completionUnknown)
        for tracking in ["", #","deliveryTracking":null"#, #","deliveryTracking":"x""#, #","deliveryTracking":{}"#,
                         #","deliveryTracking":{"schema":"bellteam.delivery-tracking.v2","admission":"accepted","completion":"unknown"}"#,
                         #","deliveryTracking":{"schema":"bellteam.delivery-tracking.v1","admission":"accepted","completion":"done"}"#,
                         #","deliveryTracking":{"schema":"bellteam.delivery-tracking.v1","admission":"accepted","completion":7}"#] {
            let row = try decode(#""delivery":"failed""# + tracking)
            XCTAssertEqual(row.status, "failed", tracking)
            XCTAssertFalse(row.completionUnknown, tracking)
        }
        // The tuple alone never changes other states.
        let delivered = try decode(#""delivery":"delivered","deliveryTracking":\#(tuple)"#)
        XCTAssertEqual(delivered.status, "delivered")
        XCTAssertFalse(delivered.completionUnknown)
    }

    func testRoomDeliveryTrackingNeedsEveryFailedParticipantAndIgnoresTopLevelEvidence() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        func room(_ routing: String, _ deliveries: String, top: String = "") throws -> TimelineMessage {
            try decoder.decode(TimelineMessage.self, from: Data("""
            {"id":"room-message","at":"2026-11-02T00:00:00Z","kind":"message","sender":{"id":"user","name":"ユーザー"},"message":"m",\
            "routing":{"status":"\(routing)","responders":["bot-a"]},"deliveries":[\(deliveries)]\(top)}
            """.utf8))
        }
        let tracking = #","deliveryTracking":{"schema":"bellteam.delivery-tracking.v1","admission":"accepted","completion":"unknown"}"#
        let a = #"{"target":"bot-a","delivery":"failed"\#(tracking)}"#
        let aBare = #"{"target":"bot-a","delivery":"failed"}"#
        let bBare = #"{"target":"bot-b","delivery":"failed"}"#
        let bOK = #"{"target":"bot-b","delivery":"delivered"}"#
        let bRunning = #"{"target":"bot-b","delivery":"running"}"#
        // All failed participants carry the tuple: neutral (a delivered or running participant does not matter).
        XCTAssertTrue(try room("ready", a).completionUnknown)
        XCTAssertTrue(try room("ready", "\(a),\(bOK)").completionUnknown)
        XCTAssertTrue(try room("ready", "\(a),\(bRunning)").completionUnknown)
        XCTAssertEqual(try room("ready", "\(a),\(bOK)").status, "failed")
        // A failed participant without evidence, routing failed, a bare failure and a top-level value stay failed.
        XCTAssertFalse(try room("ready", "\(a),\(bBare)").completionUnknown)
        XCTAssertFalse(try room("failed", a).completionUnknown)
        XCTAssertFalse(try room("ready", aBare).completionUnknown)
        XCTAssertFalse(try room("ready", aBare, top: tracking).completionUnknown)
        XCTAssertFalse(try room("ready", "").completionUnknown)
    }

    func testRoomSenderNameAddsTheAssignmentOnlyWhenPresent() throws {
        for (position, expected) in [("BellTeam統括", "ユキ（BellTeam統括）"), (" 担当 ", "ユキ（担当）"), ("  ", "ユキ"), ("", "ユキ")] {
            let bot = try JSONDecoder().decode(Bot.self, from: Data("""
            {"id":"bot-a","name":"ユキ","displayName":"ユキ x","harness":"claude","model":"","reasoningEffort":"","fastMode":false,
             "color":"indigo","profileText":"","personality":"","speechStyle":"","position":"\(position)","role":"","avatar":"","online":true}
            """.utf8))
            XCTAssertEqual(bot.roomSenderName, expected)
        }
    }

    func testFoldedRoomSendNamesRecipientsAndTheUnreached() throws {
        func row(_ deliveries: String) throws -> TimelineMessage {
            let decoder = JSONDecoder()
            decoder.keyDecodingStrategy = .convertFromSnakeCase
            return try decoder.decode(TimelineMessage.self, from: Data("""
            {"id":"r","direction":"outgoing","at":"2026-11-02T00:00:00Z","delivery":"failed","deliveries":[\(deliveries)]}
            """.utf8))
        }
        func entry(_ name: String, _ delivery: String, _ extra: String = "") -> String {
            #"{"target":"\#(name)","name":"\#(name)","delivery":"\#(delivery)"\#(extra)}"#
        }
        XCTAssertNil(try row(entry("A", "failed")).roomSend)
        XCTAssertNil(try row(#"{"target":"a","delivery":"failed"},{"target":"b","delivery":"failed"}"#).roomSend)
        let clone = #","to_seat":{"kind":"clone","clone_id":"0123456789ab","number":2}"#
        let tracking = #","deliveryTracking":{"schema":"bellteam.delivery-tracking.v1","admission":"accepted","completion":"unknown"}"#
        let send = try XCTUnwrap(row([entry("A", "delivered"), entry("B", "failed", clone), entry("C", "failed", tracking),
                                      entry("D", "unknown"), entry("E", "stopped")].joined(separator: ",")).roomSend)
        let separator = String(localized: "roomSend.separator")
        let b = String(localized: "\("B")（\(CloneRef(cloneId: "", number: 2).label)）")
        XCTAssertEqual(send.recipients, String(localized: "\(String(localized: "\(["A", b].joined(separator: separator))ほか\(3)人"))宛て"))
        XCTAssertEqual(send.lines.map(\.text), [String(localized: "届かなかった相手：\(b)"), String(localized: "届いたか確認できない相手：\("D")"),
                                                String(localized: "完了を確認できない相手：\("C")"), String(localized: "中断した相手：\("E")")])
        XCTAssertEqual(send.lines.map(\.danger), [true, false, false, false])
        XCTAssertEqual(try row([entry("A", "delivered"), entry("B", "delivered"), entry("C", "delivered")].joined(separator: ",")).roomSend?.lines, [])
    }

    func testMalformedDeliveryTrackingDecodesWithoutThrowing() throws {
        let decoder = JSONDecoder()
        for value in [#""text""#, "42", "[1]", "true", #"{"schema":1,"admission":[],"completion":{}}"#] {
            let message = try decoder.decode(TimelineMessage.self, from: Data("""
            {"id":"r","at":"2026-11-02T00:00:00Z","delivery":"failed","deliveryTracking":\(value),
             "deliveries":[{"target":"bot-a","delivery":"failed","deliveryTracking":\(value)}]}
            """.utf8))
            XCTAssertEqual(message.id, "r", value)
            XCTAssertEqual(message.deliveries?.count, 1, value)
            XCTAssertFalse(message.completionUnknown, value)
            XCTAssertEqual(message.status, "failed", value)
        }
    }

    func testSelectedPartCopiesWithoutTheRestOfTheMessage() async throws {
        // 試験用の内容を先に書き、別プロセスのクリップボードを読む許可ダイアログを避ける。
        UIPasteboard.general.items = []
        defer { UIPasteboard.general.items = [] }
        let (window, view) = try await renderedMessage("前の文章 **コピーする部分** 後の文章")
        defer { window.isHidden = true }
        view.selectedRange = (view.text as NSString).range(of: "コピーする部分")
        view.copy(nil)
        XCTAssertEqual(UIPasteboard.general.string, "コピーする部分")
    }

    func testSelectableMessageRetainsMarkdownAndLinks() async throws {
        let (window, view) = try await renderedMessage("## 見出し\n\n**太字**と*斜体*、`code`、[資料](https://example.org)\n次の行")
        defer { window.isHidden = true }
        let text = try XCTUnwrap(view.attributedText)
        XCTAssertFalse(text.string.contains("##"))
        let boldIndex = (text.string as NSString).range(of: "太字").location
        let bold = try XCTUnwrap(text.attribute(.font, at: boldIndex, effectiveRange: nil) as? UIFont)
        XCTAssertTrue(bold.fontDescriptor.symbolicTraits.contains(.traitBold))
        let heading = try XCTUnwrap(text.attribute(.font, at: 0, effectiveRange: nil) as? UIFont)
        XCTAssertGreaterThan(heading.pointSize, bold.pointSize)
        let italicIndex = (text.string as NSString).range(of: "斜体").location
        let italic = try XCTUnwrap(text.attribute(.font, at: italicIndex, effectiveRange: nil) as? UIFont)
        XCTAssertTrue(italic.fontDescriptor.symbolicTraits.contains(.traitItalic))
        let linkIndex = (text.string as NSString).range(of: "資料").location
        XCTAssertEqual(text.attribute(.link, at: linkIndex, effectiveRange: nil) as? URL,
                       URL(string: "https://example.org"))
        XCTAssertTrue(text.string.contains("\n次の行") || text.string.contains("\u{2028}次の行"))
    }

    func testBareAndNamedLinksRemainTappable() async throws {
        let (window, view) = try await renderedMessage("参照 https://example.com と [資料](https://example.org/path)\n次の行")
        defer { window.isHidden = true }
        let text = try XCTUnwrap(view.attributedText)
        var links: [String] = []
        text.enumerateAttribute(.link, in: NSRange(location: 0, length: text.length)) { value, _, _ in
            if let url = value as? URL { links.append(url.absoluteString) }
        }
        XCTAssertEqual(links, ["https://example.com", "https://example.org/path"])
        XCTAssertTrue(text.string.contains("\n次の行") || text.string.contains("\u{2028}次の行"))
    }

    func testTableRendersAsAttachmentAndCopiesItsCells() async throws {
        UIPasteboard.general.items = []
        defer { UIPasteboard.general.items = [] }
        let (window, view) = try await renderedMessage("| 項目 | 状態 |\n| --- | --- |\n| 調査 | 完了 |")
        defer { window.isHidden = true }
        let text = try XCTUnwrap(view.attributedText)
        var attachments = 0
        text.enumerateAttribute(.attachment, in: NSRange(location: 0, length: text.length)) { value, _, _ in
            if value is NSTextAttachment { attachments += 1 }
        }
        XCTAssertEqual(attachments, 1)
        view.selectedRange = NSRange(location: 0, length: text.length)
        view.copy(nil)
        let copied = try XCTUnwrap(UIPasteboard.general.string)
        XCTAssertTrue(copied.contains("項目\t状態"))
        XCTAssertTrue(copied.contains("調査\t完了"))
    }

    private func renderedMessage(_ source: String) async throws -> (UIWindow, UITextView) {
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 340, height: 800))
        let host = UIHostingController(rootView: MessageText(source: source))
        window.rootViewController = host
        window.makeKeyAndVisible()
        for _ in 0..<100 {
            window.layoutIfNeeded()
            if let text = textView(in: host.view), text.attributedText.length > 0 { return (window, text) }
            try await Task.sleep(for: .milliseconds(20))
        }
        window.isHidden = true
        throw NSError(domain: "Markdown表示試験", code: 1,
                      userInfo: [NSLocalizedDescriptionKey: "本文の描画が完了しませんでした"])
    }

    private func textView(in view: UIView) -> UITextView? {
        if let text = view as? UITextView { return text }
        for child in view.subviews {
            if let text = textView(in: child) { return text }
        }
        return nil
    }

    func testPortraitColorsProduceDifferentBubbleTones() throws {
        func portrait(_ color: UIColor) -> CGImage {
            UIGraphicsImageRenderer(size: CGSize(width: 48, height: 48)).image { context in
                color.setFill()
                context.fill(CGRect(x: 0, y: 0, width: 48, height: 48))
            }.cgImage!
        }
        let red = try XCTUnwrap(AvatarTone.representativeColor(portrait(.red)))
        let blue = try XCTUnwrap(AvatarTone.representativeColor(portrait(.blue)))
        var redHue: CGFloat = 0, blueHue: CGFloat = 0
        var saturation: CGFloat = 0, brightness: CGFloat = 0, alpha: CGFloat = 0
        red.getHue(&redHue, saturation: &saturation, brightness: &brightness, alpha: &alpha)
        blue.getHue(&blueHue, saturation: &saturation, brightness: &brightness, alpha: &alpha)
        XCTAssertLessThan(redHue, 0.05)
        XCTAssertGreaterThan(blueHue, 0.55)
        XCTAssertLessThan(blueHue, 0.75)
        XCTAssertNil(AvatarTone.representativeColor(portrait(.white)))
    }

    func testWheelNotchesAddUpAndStopWithinFiniteDistance() {
        // 同じ向きのノッチは速度へ積み、逆向きは止める。減速は有限距離で止まる。
        let one = WheelScrollSmoother.velocity(adding: 30, to: 0)
        XCTAssertGreaterThan(one, 0)
        XCTAssertGreaterThan(WheelScrollSmoother.velocity(adding: 30, to: one), one)
        XCTAssertEqual(WheelScrollSmoother.velocity(adding: -30, to: one), -one)
        var velocity = one, distance: CGFloat = 0, frames = 0
        while abs(velocity) >= 20 {
            distance += velocity / 60
            velocity *= WheelScrollSmoother.decayPerFrame
            frames += 1
            XCTAssertLessThan(frames, 600)
        }
        XCTAssertEqual(distance, 30 * WheelScrollSmoother.travelPerNotch, accuracy: 30 * WheelScrollSmoother.travelPerNotch * 0.15)
    }

    func testAllSchedulesResponseMapsSourcesToTargets() throws {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let response = try decoder.decode(AllSchedulesResponse.self, from: Data(#"{"sources":[{"kind":"bot","id":"bot-a","name":"A","schedules":[]},{"kind":"room","id":"room-b","name":"B","schedules":[]},{"kind":"other","id":"x","name":"X","schedules":[]}]}"#.utf8))
        XCTAssertEqual(response.sources.map(\.target), [.bot("bot-a"), .room("room-b"), nil])
        XCTAssertThrowsError(try response.schedules(expected: []), "未知の種類")

        func decode(_ text: String) throws -> AllSchedulesResponse {
            try decoder.decode(AllSchedulesResponse.self, from: Data(text.utf8))
        }
        let bot = #"{"kind":"bot","id":"bot-a","name":"A","schedules":[]}"#
        let room = #"{"kind":"room","id":"room-b","name":"B","schedules":[]}"#
        let expected: Set<ChatTarget> = [.bot("bot-a"), .room("room-b")]
        XCTAssertEqual(try decode(#"{"sources":[\#(bot),\#(room)]}"#).schedules(expected: expected).count, 2)
        XCTAssertThrowsError(try decode(#"{"sources":[\#(bot)]}"#).schedules(expected: expected), "欠けた持ち主")
        XCTAssertThrowsError(try decode(#"{"sources":[\#(bot),\#(bot),\#(room)]}"#).schedules(expected: expected), "重複")
    }

    @MainActor
    func testClearedConversationPagesRejectLateResponses() {
        let store = AppStore()
        let page = ConversationPage(items: [], hasMore: false, remainingBefore: 0)
        let generation = store.conversationGeneration
        store.clearConversationPages()
        store.remember(page, for: .bot("bot-a"), generation: generation)
        XCTAssertNil(store.conversationPages[.bot("bot-a")])
        store.remember(page, for: .bot("bot-a"), generation: store.conversationGeneration)
        XCTAssertNotNil(store.conversationPages[.bot("bot-a")])
        for index in 0..<AppStore.conversationPageLimit { store.remember(page, for: .bot("fill-\(index)"), generation: store.conversationGeneration) }
        XCTAssertNil(store.conversationPages[.bot("bot-a")])
        XCTAssertEqual(store.conversationPages.count, AppStore.conversationPageLimit)
    }

    func testRoomLeadSplit() {
        XCTAssertEqual(RoomLead("了解です"), RoomLead(first: "了解です", rest: ""))
        XCTAssertEqual(RoomLead("結論\n\n- a\n- b"), RoomLead(first: "結論", rest: "- a\n- b"))
        XCTAssertEqual(RoomLead("- a\n- b"), RoomLead(first: "", rest: "- a\n- b"))
        XCTAssertEqual(RoomLead("```\ncode\n```"), RoomLead(first: "", rest: "```\ncode\n```"))
        XCTAssertEqual(RoomLead("1. x").first, "")
    }
}
