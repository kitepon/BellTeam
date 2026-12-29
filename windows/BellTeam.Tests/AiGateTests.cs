using System.Net.Http;
using BellTeam.App;
using BellTeam.Core;
using Kitepon.LoginBilling.Desktop;

namespace BellTeam.Tests;

// login-billing 1.76 B1/D1.5: without a paid period only the first setup's guide Bot may use AI, and a refusal sends nothing.
[Collection("AccountState")]
public sealed class AiGateTests
{
    private sealed class BrokenStore : IPassStore
    {
        public StoredPass? Read() => throw new LoginBillingException("pass_store_unavailable", 0, "x");
        public void Write(StoredPass pass) => throw new LoginBillingException("pass_store_unavailable", 0, "x");
        public void Delete() => throw new LoginBillingException("pass_store_unavailable", 0, "x");
    }

    private static async Task<(Workspace Workspace, List<string> Sent)> Connected(string? setup)
    {
        var sent = new List<string>();
        var workspace = new Workspace(origin => new BellApi(origin, new StubHandler((request, _) =>
        {
            var path = request.RequestUri!.AbsolutePath;
            if (request.Method != HttpMethod.Get) { sent.Add(path); return Task.FromResult(StubHandler.Json("""{"id":"m2","delivery":{"id":"m2"}}""")); }
            if (path == "/api/setup") return Task.FromResult(setup is null ? StubHandler.Json("{}", System.Net.HttpStatusCode.InternalServerError) : StubHandler.Json(setup));
            return Task.FromResult(StubHandler.Json(path switch { "/api/session" => "{\"authenticated\":true,\"authMode\":\"local\"}", "/api/bots" => ApiTests.Bots, "/api/owner" => ApiTests.Owner, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, _ => ApiTests.Page }));
        })));
        await workspace.ConnectAsync("http://localhost", listen: false);
        return (workspace, sent);
    }

    private static string Guide(bool complete) => "{\"phase\":\"ready\",\"harnesses\":[],\"guideBotId\":\"bot-bell\",\"complete\":" + (complete ? "true" : "false") + "}";

    private static async Task Type(Workspace workspace, bool room, string text)
    {
        await workspace.SelectAsync(workspace.Entries.Single(item => item.Target.IsRoom == room));
        workspace.DraftText = text;
        await workspace.SendAsync();
    }

    [Theory]
    [InlineData(null)]
    [InlineData("done")]
    public async Task UnpaidSendsNothingAndKeepsTheDraft(string? setup)
    {
        var (workspace, sent) = await Connected(setup is null ? null : Guide(true));
        using var _ = workspace;
        workspace.Paid = () => false;
        await Type(workspace, room: false, "本文");
        Assert.Equal("本文", workspace.DraftText);
        Assert.Equal(LocalFormText.AiRefused, workspace.SendError);
        var bot = workspace.Entries.Single(item => !item.Target.IsRoom).Target;
        Assert.Equal(LocalFormText.AiRefused, await workspace.ForwardAsync(workspace.Messages[0].Message, bot, ""));
        await Assert.ThrowsAsync<AiNotAllowedException>(() => workspace.AnswerAsync("q1", "はい", null, "bot-bell"));
        await Assert.ThrowsAsync<AiNotAllowedException>(() => workspace.AnswerSeatRequestAsync("r1", null, "allow", "bot-bell"));
        await Assert.ThrowsAsync<AiNotAllowedException>(() => workspace.RestartBotAsync("bot-bell", default));
        await Assert.ThrowsAsync<AiNotAllowedException>(() => workspace.SaveScheduleAsync(bot, null, [], default));
        Assert.Empty(sent);
    }

    [Fact]
    public async Task TheFirstSetupGuideIsFreeButARoomIsNot()
    {
        var (workspace, sent) = await Connected(Guide(false));
        using var _ = workspace;
        workspace.Paid = () => false;
        await Type(workspace, room: true, "部屋へ");
        Assert.Empty(sent);
        await Type(workspace, room: false, "案内役へ");
        Assert.Equal(["/api/bots/bot-bell/messages"], sent);
    }

    [Fact]
    public async Task AnExpiryAppliesAtTheNextPress()
    {
        var (workspace, sent) = await Connected(Guide(true));
        using var _ = workspace;
        var paid = true; workspace.Paid = () => paid;
        await Type(workspace, room: false, "一通目");
        paid = false;
        await Type(workspace, room: false, "二通目");
        Assert.Single(sent);
        Assert.Equal("二通目", workspace.DraftText);
    }

    [Fact]
    public void AStoreTheLibraryCannotReadIsNotPaid()
    {
        var before = AccountStore.Local;
        AccountStore.Local = AccountStore.Create(new BrokenStore());
        try { Assert.Null(AccountStore.Paid); }
        finally { AccountStore.Local = before; }
    }
}
