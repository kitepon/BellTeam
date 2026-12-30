using System.Net;
using System.Text;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class RoomAvatarFallbackTests
{
    private sealed class Server(string roomAvatar) : HttpMessageHandler
    {
        private readonly HttpMessageInvoker inner = new(new FakeServer());
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var body = request.RequestUri!.PathAndQuery switch
            {
                "/api/bots?avatar=omit&profile=omit" => """{"bots":[{"id":"b1","name":"ベル","displayName":"ベル","online":true,"avatarVersion":"v9"}]}""",
                "/api/rooms?avatar=omit" => "{\"rooms\":[{\"id\":\"r1\",\"name\":\"部屋\",\"memberIds\":[\"b1\"],\"defaultBotId\":\"b1\",\"avatarVersion\":\"" + roomAvatar + "\"}]}",
                _ => null
            };
            return body is null ? await inner.SendAsync(request, token) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }
    }

    [Theory]
    [InlineData("", "http://localhost:8788/api/bots/b1/avatar?v=v9")]
    [InlineData("own", "http://localhost:8788/api/rooms/r1/avatar?v=own")]
    public async Task ARoomWithoutItsOwnAvatarShowsTheDefaultMembersAndItsOwnWins(string roomAvatar, string expected)
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server(roomAvatar)));
        await workspace.ConnectAsync("http://localhost:8788/", listen: false);
        Assert.Equal(expected, workspace.Entries.Single(item => item.Target.IsRoom).AvatarUrl);
    }
}
