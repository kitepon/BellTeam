using System.IO;
using System.Net;
using System.Net.Http;
using System.Runtime.CompilerServices;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class JobTitlesTests
{
    // Belota's real server fixtures (members/job-title-4layer-i02, test/fixtures/job-titles), copied unchanged.
    private static string Fixture(string name, [CallerFilePath] string here = "") => File.ReadAllText(Path.Combine(Path.GetDirectoryName(here)!, "Fixtures", "job-titles", name));

    [Fact]
    public async Task ClientDecodesTheServersRealAnswersAndUsesTheContractRoutes()
    {
        var calls = new List<string>();
        using var api = new BellApi(new Uri("http://localhost"), new StubHandler((request, _) =>
        {
            calls.Add(request.Method + " " + request.RequestUri!.PathAndQuery + " " + (request.Content is null ? "" : request.Content.ReadAsStringAsync().Result));
            var json = request.RequestUri.AbsolutePath switch
            {
                "/api/job-titles" when request.Method == HttpMethod.Get => Fixture("get-job-titles.json"),
                "/api/job-title-requests" => Fixture("get-job-title-requests.json"),
                "/api/job-title-requests/decision" => Fixture("post-decision-results.json"),
                _ => "{}",
            };
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(json, System.Text.Encoding.UTF8, "application/json") });
        }));
        var list = await JobTitles.ListAsync(api);
        Assert.Equal(1L, list.Version); Assert.Equal(["coordinator", "general"], list.Titles.Select(title => title.Id));
        var requests = await JobTitles.PendingAsync(api);
        var request = requests[0];
        Assert.True(request.Pending);
        Assert.Equal(3, request.Diff!.Length);
        Assert.Equal("delete", request.Diff[0].Op); Assert.Equal("coordinator", request.Diff[0].Id); Assert.StartsWith("- # 統括", request.DiffText);
        Assert.Equal(("B", "統括", ""), (request.AffectedBots[0].Name, request.AffectedBots[0].FromText, request.AffectedBots[0].ToText));
        Assert.Equal(("N", "", "一般"), (request.AffectedBots[1].Name, request.AffectedBots[1].FromText, request.AffectedBots[1].ToText));
        Assert.Equal("general", request.AffectedBots[1].To!.Id);

        var results = await JobTitles.DecideAllAsync(api, ["request-1", "request-2"], true);
        Assert.False(results[0].Failed); Assert.Equal("approved", results[0].State);
        Assert.True(results[1].Failed); Assert.Equal(("JOB_TITLES_STALE", 409), (results[1].Error!.Code, results[1].Error!.Status));

        await JobTitles.DecideAsync(api, "q1", true); await JobTitles.CreateAsync(api, "n", "r", 3); await JobTitles.UpdateAsync(api, "t1", "n", "r", 3); await JobTitles.DeleteAsync(api, "t1", 3); await JobTitles.AssignAsync(api, "b2", "");
        Assert.Equal(["POST /api/job-title-requests/q1/approve", "POST /api/job-titles", "PUT /api/job-titles/t1", "DELETE /api/job-titles/t1?baseVersion=3", "PUT /api/bots/b2/job-title"], calls.Skip(3).Select(call => string.Join(' ', call.Split(' ').Take(2))));
        Assert.Contains("\"decision\":\"approve\"", calls[2]); Assert.Contains("\"jobTitleId\":\"\"", calls[^1]);
    }

    [Fact]
    public void TheChangeNoticeIsATypelessMessagesEventWithTheTopic()
    {
        var data = Fixture("events-job-titles.txt").Split('\n').Single(line => line.StartsWith("data: ")).Substring(6);
        var item = JsonDocument.Parse(data).RootElement;
        Assert.False(item.TryGetProperty("type", out _));
        Assert.True(JobTitles.IsNotice(item));
        Assert.False(JobTitles.IsNotice(JsonDocument.Parse("""{"all":false,"topics":["bots"],"botIds":[],"roomIds":[]}""").RootElement));
    }
}
