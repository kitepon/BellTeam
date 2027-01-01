using System.Collections.Specialized;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Windows.Data;
using BellTeam.App;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

// Stage-4 F71 (conditional /api/bots) and F49 (only changed sidebar rows are touched).
public sealed class SidebarRefreshTests
{
    private static HttpResponseMessage Gzip(string json, string etag)
    {
        using var bytes = new MemoryStream();
        using (var zip = new GZipStream(bytes, CompressionMode.Compress)) zip.Write(Encoding.UTF8.GetBytes(json));
        var response = new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(bytes.ToArray()) };
        response.Content.Headers.ContentType = new("application/json"); response.Content.Headers.ContentEncoding.Add("gzip");
        response.Headers.ETag = EntityTagHeaderValue.Parse(etag);
        return response;
    }

    [Fact]
    public async Task TheMemberListIsReadConditionallyAndA304IsNotASignOut()
    {
        var sent = new List<string>();
        using var api = new BellApi(new("http://localhost/"), new StubHandler((request, _) =>
        {
            sent.Add(request.Headers.IfNoneMatch.ToString() + "|" + request.Headers.AcceptEncoding);
            return Task.FromResult(request.Headers.IfNoneMatch.Count == 0 ? Gzip(ApiTests.Bots, "W/\"v1\"") : new HttpResponseMessage(HttpStatusCode.NotModified));
        }));
        var signOuts = 0; api.AuthenticationRequired += () => signOuts++;
        for (var read = 0; read < 2; read++) Assert.Equal("bot-bell", (await api.GetAsync<BotsResponse>("/api/bots?avatar=omit")).Bots[0].Id);
        api.ClearCache();
        await api.GetAsync<BotsResponse>("/api/bots?avatar=omit");
        Assert.Equal(["|gzip", "W/\"v1\"|gzip", "|gzip"], sent);
        Assert.Equal(0, signOuts);
    }

    // read-light.md D7: a newest message page is asked for with its tag; an older page and a page by id are not, and at most four are kept.
    [Fact]
    public async Task TheNewestMessagePagesAreReadConditionallyAndFourAreKept()
    {
        var sent = new List<string>();
        using var api = new BellApi(new("http://localhost/"), new StubHandler((request, _) =>
        {
            sent.Add(request.Headers.IfNoneMatch.Count == 0 ? "-" : "tag");
            return Task.FromResult(request.Headers.IfNoneMatch.Count == 0 ? Gzip(ApiTests.Page, "W/\"v1\"") : new HttpResponseMessage(HttpStatusCode.NotModified));
        }));
        async Task<string> Read(string path) { sent.Clear(); await api.GetAsync<MessagePage>(path); return sent.Single(); }
        string Page(int at) => "/api/rooms/r" + at + "/messages?limit=10";
        for (var at = 1; at <= 4; at++) Assert.Equal("-", await Read(Page(at)));
        Assert.Equal("tag", await Read(Page(1))); // the 304 is answered from the kept body
        foreach (var path in new[] { "/api/bots/a/messages?limit=10&before=m", "/api/bots/a/messages?after=m", "/api/bots/a/messages?ids=m" })
        { Assert.Equal("-", await Read(path)); Assert.Equal("-", await Read(path)); }
        Assert.Equal("-", await Read("/api/bots/a/messages?limit=10&seat=main")); // the fifth drops the oldest
        Assert.Equal("tag", await Read(Page(2)));
        Assert.Equal("-", await Read(Page(1)));
    }

    [Fact]
    public async Task AServerWithoutATagIsReadInFullEveryTime()
    {
        var tags = 0;
        using var api = new BellApi(new("http://localhost/"), new StubHandler((request, _) => { tags += request.Headers.IfNoneMatch.Count; return Task.FromResult(StubHandler.Json(ApiTests.Page)); }));
        foreach (var path in new[] { "/api/rooms?avatar=omit", "/api/rooms/r/messages?limit=10" }) { await api.GetAsync<MessagePage>(path); await api.GetAsync<MessagePage>(path); }
        Assert.Equal(0, tags);
    }

    private const string Bots = """{"bots":[{"id":"a","name":"a","displayName":"a","seatLaunch":{"code":"X","action":"y"},"configurationApplication":{"state":"failed","message":"m"},"recent":{"id":"1","at":"2026-10-13T01:00:00Z"}},{"id":"b","name":"b","displayName":"b","recent":{"id":"2","at":"2026-10-13T02:00:00Z"}}]}""";

    [Fact]
    public async Task ARefreshTouchesOnlyTheRowsThatChanged()
    {
        var bots = Bots;
        using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler((request, _) => Task.FromResult(StubHandler.Json(request.RequestUri!.AbsolutePath switch
        {
            "/api/session" => "{\"authenticated\":true,\"authMode\":\"local\"}",
            "/api/bots" => bots, "/api/owner" => ApiTests.Owner, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, _ => ApiTests.Page
        })))));
        await workspace.ConnectAsync("http://localhost", listen: false);
        await workspace.SelectAsync(workspace.Entries.Single(item => item.Target.Id == "a"));
        var view = new ListCollectionView(workspace.Entries); view.GroupDescriptions.Add(new PropertyGroupDescription(nameof(ConversationEntry.Group)));
        var before = workspace.Entries.ToArray();
        var actions = new List<NotifyCollectionChangedAction>(); workspace.Entries.CollectionChanged += (_, args) => actions.Add(args.Action);
        var reselected = 0; workspace.PropertyChanged += (_, args) => { if (args.PropertyName == nameof(workspace.Selected)) reselected++; };

        await workspace.RefreshAsync();
        Assert.Empty(actions); Assert.Equal(before, workspace.Entries, ReferenceEqualityComparer.Instance);

        bots = Bots.Replace("01:00:00Z", "03:00:00Z"); // a gets the newest message: it moves above b and is replaced
        await workspace.RefreshAsync();
        Assert.Equal(["room-work", "a", "b"], workspace.Entries.Select(item => item.Target.Id));
        Assert.Equal([NotifyCollectionChangedAction.Move, NotifyCollectionChangedAction.Replace], actions);
        Assert.Same(workspace.Entries[1], workspace.Selected);
        Assert.Equal(workspace.Entries, view.Cast<ConversationEntry>(), ReferenceEqualityComparer.Instance);

        reselected = 0; workspace.Search = "b";
        Assert.Equal(0, reselected);
        workspace.Search = "";
        Assert.Equal(1, reselected);
        Assert.Equal(workspace.Entries, view.Cast<ConversationEntry>(), ReferenceEqualityComparer.Instance);
    }

    // F71: profile=omit leaves the four texts out of the list; the opened member reads them once and keeps them across list reads.
    [Theory]
    [InlineData("", 1)]
    [InlineData(",\"profileText\":\"\",\"personality\":\"\",\"speechStyle\":\"\",\"role\":\"in list\"", 0)]
    public async Task TheOpenedMembersTextsAreReadOnDemand(string listed, int reads)
    {
        var detailReads = 0; var name = "a";
        using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler((request, _) =>
        {
            if (request.RequestUri!.AbsolutePath == "/api/bots/a") { detailReads++; Assert.Equal("?avatar=omit", request.RequestUri.Query); }
            if (request.RequestUri.AbsolutePath == "/api/bots") Assert.Contains("profile=omit", request.RequestUri.Query);
            return Task.FromResult(StubHandler.Json(request.RequestUri.AbsolutePath switch
            {
                "/api/session" => "{\"authenticated\":true,\"authMode\":\"local\"}",
                "/api/bots" => $$"""{"bots":[{"id":"a","name":"{{name}}","displayName":"a"{{listed}}}]}""",
                "/api/bots/a" => """{"bot":{"id":"a","name":"a","harness":"claude","profileText":"p","personality":"q","speechStyle":"s","role":"r"}}""",
                "/api/owner" => ApiTests.Owner, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, _ => ApiTests.Page
            }));
        })));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var row = workspace.Entries.Single(item => item.Target.Id == "a");
        Assert.Equal(reads == 0, row.Bot!.ProfileLoaded);
        await workspace.SelectAsync(row);
        name = "renamed"; await workspace.RefreshAsync();
        Assert.Equal(reads, detailReads);
        Assert.True(workspace.Selected!.Bot!.ProfileLoaded);
        Assert.Equal(reads == 1 ? "r" : "in list", workspace.Selected.Bot.Role);
        Assert.Equal("renamed", workspace.Selected.Bot.Name);
        Assert.Null(workspace.ActionError);
    }
}
