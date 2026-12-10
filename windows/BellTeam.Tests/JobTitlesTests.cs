using System.Net;
using System.Net.Http;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class JobTitlesTests
{
    [Fact]
    public async Task ClientUsesTheContractRoutesAndShowsTheServersDiff()
    {
        var calls = new List<string>();
        using var api = new BellApi(new Uri("http://localhost"), new StubHandler((request, _) =>
        {
            calls.Add(request.Method + " " + request.RequestUri!.PathAndQuery + " " + (request.Content is null ? "" : request.Content.ReadAsStringAsync().Result));
            var json = request.RequestUri.AbsolutePath switch
            {
                "/api/job-titles" when request.Method == HttpMethod.Get => """{"version":3,"titles":[{"id":"t1","name":"統括","rules":"r"}]}""",
                "/api/job-title-requests" => """{"requests":[{"id":"q1","requester":{"id":"b1","name":"ベル"},"reason":"why","baseVersion":3,"state":"pending","changes":[],"diff":["+ rule"],"affectedBots":[{"id":"b2","name":"アニス","from":"","to":"統括"}]}]}""",
                _ => "{}",
            };
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json, System.Text.Encoding.UTF8, "application/json") });
        }));
        var list = await JobTitles.ListAsync(api);
        Assert.Equal((3L, "統括"), (list.Version, Assert.Single(list.Titles).Name));
        var request = Assert.Single(await JobTitles.PendingAsync(api));
        Assert.True(request.Pending); Assert.Equal("+ rule", request.DiffText); Assert.Equal("統括", Assert.Single(request.AffectedBots).To);
        await JobTitles.DecideAsync(api, "q1", true); await JobTitles.DecideAllAsync(api, ["q1", "q2"], false);
        await JobTitles.CreateAsync(api, "n", "r", 3); await JobTitles.UpdateAsync(api, "t1", "n", "r", 3); await JobTitles.DeleteAsync(api, "t1", 3); await JobTitles.AssignAsync(api, "b2", "");
        Assert.Equal(["POST /api/job-title-requests/q1/approve", "POST /api/job-title-requests/decision", "POST /api/job-titles", "PUT /api/job-titles/t1", "DELETE /api/job-titles/t1?baseVersion=3", "PUT /api/bots/b2/job-title"], calls.Skip(2).Select(call => string.Join(' ', call.Split(' ').Take(2))));
        Assert.Contains("\"decision\":\"reject\"", calls[^5]); Assert.Contains("\"jobTitleId\":\"\"", calls[^1]);
    }
}
