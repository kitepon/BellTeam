using System.Windows.Documents;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// workspace-panel client: the one-time ticket request and the file paths a chat message makes clickable.
public sealed class WorkspaceFrameTests
{
    [Fact]
    public async Task PanelTicketIsPostedWithBotAndPathAndOpenPathIsJoinedToTheOrigin()
    {
        var seen = new List<(string Method, string Path, string Body)>();
        using var api = new BellApi(new("http://localhost:18891/"), new StubHandler(async (request, _) => { seen.Add((request.Method.Method, request.RequestUri!.AbsolutePath, await request.Content!.ReadAsStringAsync())); return StubHandler.Json("""{"ticket":"t","expiresInSeconds":30,"openPath":"/api/workspace/panel/open?ticket=t"}"""); }));
        var address = await api.WorkspacePanelAsync("bot-1", "/srv/a/b.txt");
        Assert.Equal("http://localhost:18891/api/workspace/panel/open?ticket=t", address.AbsoluteUri);
        Assert.Equal(("POST", "/api/workspace/panel-ticket", """{"botId":"bot-1","roomId":null,"path":"/srv/a/b.txt"}"""), seen.Single());
        await api.WorkspacePanelAsync(null, null, roomId: "room-1");
        Assert.Equal("""{"botId":null,"roomId":"room-1","path":null}""", seen.Last().Body);
    }

    [Fact]
    public void RoomWithoutAvatarShowsItsDefaultMembersAndOwnAvatarWins()
    {
        var bot = new Bot { Id = "bot-1", Name = "a", DisplayName = "a", AvatarVersion = "v9" };
        var room = new Room { Id = "r", Name = "r", MemberIds = ["bot-1"], DefaultBotId = "bot-1" };
        ConversationEntry Entry(Room room, Bot? fallback) => new(new("r", true), "r", "", DateTimeOffset.MinValue, null, room, "http://h/", FallbackBot: fallback);
        Assert.Equal("http://h/api/bots/bot-1/avatar?v=v9", Entry(room, bot).AvatarUrl);
        Assert.Null(Entry(room, null).AvatarUrl);
        Assert.Null(Entry(room, bot with { AvatarVersion = "" }).AvatarUrl);
        Assert.Equal("http://h/api/rooms/r/avatar?v=own", Entry(room with { AvatarVersion = "own" }, bot).AvatarUrl);
    }

    [Fact]
    public void ServerPathsInMessagesBecomeLinksThatOpenThemAndOtherTextStaysPlain()
    {
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try
            {
                var opened = new List<string>();
                var document = MarkdownView.Parse("見て /srv/bellteam/a.md と `/home/bell/x/y.txt` と https://example.com/a/b と /tmp と 末尾 /srv/z/q. と docs/plan.md、src/foo.mjs、A/B、iOS/Mac、[x](file:///srv/f.md#L3)", opened.Add);
                var links = document.Blocks.OfType<Paragraph>().SelectMany(Descendants).OfType<Hyperlink>().Where(link => link.NavigateUri is null).ToArray(); // the https address keeps its own web link
                Assert.Equal(["/srv/bellteam/a.md", "/home/bell/x/y.txt", "/srv/z/q", "docs/plan.md", "src/foo.mjs", "x"], links.Select(link => new TextRange(link.ContentStart, link.ContentEnd).Text).ToArray());
                foreach (var link in links) link.DoClick();
                Assert.Equal(["/srv/bellteam/a.md", "/home/bell/x/y.txt", "/srv/z/q", "docs/plan.md", "src/foo.mjs", "/srv/f.md"], opened);
                Assert.Empty(MarkdownView.Parse("/srv/bellteam/a.md").Blocks.OfType<Paragraph>().SelectMany(Descendants).OfType<Hyperlink>()); // no opener: plain text
            }
            catch (Exception error) { failure = error; }
        });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join();
        if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
    }

    private static IEnumerable<Inline> Descendants(Paragraph paragraph) => paragraph.Inlines.SelectMany(Flatten);
    private static IEnumerable<Inline> Flatten(Inline inline) => inline is Span span && inline is not Hyperlink ? span.Inlines.SelectMany(Flatten) : [inline];
}
