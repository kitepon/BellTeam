import XCTest
@testable import BellBot

final class RoomDisplayAvatarTests: XCTestCase {
    private func bot(_ id: String, avatar: String) throws -> Bot {
        try JSONDecoder().decode(Bot.self, from: Data("""
        {"id":"\(id)","name":"n","displayName":"\(id)","harness":"h","model":"m","reasoningEffort":"e","fastMode":false,
         "color":"c","profileText":"","personality":"","speechStyle":"","position":"","role":"","avatar":"\(avatar)","online":false}
        """.utf8))
    }

    func testRoomWithoutOwnAvatarShowsTheDefaultBots() throws {
        let bots = [try bot("a", avatar: "A-IMG"), try bot("b", avatar: "")]
        var room = Room(id: "r", name: "r", purpose: "", memberIds: ["a", "b"], avatar: "", recent: nil, defaultBotId: "a")
        XCTAssertEqual(room.displayAvatar(bots: bots), "A-IMG")
        room.avatar = "OWN"
        XCTAssertEqual(room.displayAvatar(bots: bots), "OWN")
        room.avatar = ""; room.avatarVersion = "v1" // custom image still loading
        XCTAssertEqual(room.displayAvatar(bots: bots), "")
        room.avatarVersion = nil; room.defaultBotId = "b"
        XCTAssertEqual(room.displayAvatar(bots: bots), "")
        room.defaultBotId = nil
        XCTAssertEqual(room.displayAvatar(bots: bots), "")
    }
}
