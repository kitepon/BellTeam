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
}
