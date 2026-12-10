using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Linux.Tests;

// Decodes the real server output pinned in test/fixtures/job-titles (read in place, not copied).
public sealed class JobTitlesFixtureTests
{
    private static string Read(string name)
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            var path = Path.Combine(dir.FullName, "test", "fixtures", "job-titles", name);
            if (File.Exists(path)) return File.ReadAllText(path);
        }
        throw new FileNotFoundException(name);
    }
    private static T Decode<T>(string name) => JsonSerializer.Deserialize<T>(Read(name), BellApi.Json)!;

    [Fact]
    public void TitleListAndRequestsDecodeWithTheServersDiffAndAffectedBots()
    {
        var list = Decode<JobTitleList>("get-job-titles.json");
        Assert.Equal(1, list.Version); Assert.Contains(list.Titles, title => title.Id == "coordinator" && title.Name == "統括");
        var requests = Decode<JobTitleRequestList>("get-job-title-requests.json").Requests;
        var first = requests[0];
        Assert.True(first.Pending); Assert.Equal(["delete", "update", "create"], first.Diff.Select(change => change.Op));
        Assert.Null(first.Diff[2].Id); Assert.StartsWith("統括\n- # 統括", first.DiffText);
        Assert.Equal(("統括", ""), (first.AffectedBots[0].FromText, first.AffectedBots[0].ToText));
        Assert.Equal(("", "一般"), (first.AffectedBots[1].FromText, first.AffectedBots[1].ToText));
        Assert.Empty(requests[1].AffectedBots);
        Assert.Equal("t-new-1", Assert.Single(Decode<JobTitleList>("get-job-titles-after-approval.json").Titles, title => title.Name == "監査").Id);
    }

    [Fact]
    public void DecisionResultsKeepTheStaleOutcome()
    {
        var results = JsonDocument.Parse(Read("post-decision-results.json")).RootElement.GetProperty("results");
        Assert.Equal(["approved", "stale"], results.EnumerateArray().Select(result => result.GetProperty("state").GetString()));
        Assert.Equal("JOB_TITLES_STALE", results[1].GetProperty("error").GetProperty("code").GetString());
    }

    [Fact]
    public void TheEventLineIsAJobTitlesChange()
    {
        var data = Read("events-job-titles.txt").Split('\n').Single(line => line.StartsWith("data: ")).Substring(6);
        var item = JsonDocument.Parse(data).RootElement;
        Assert.True(JobTitles.InTopics(item));
        Assert.False(JobTitles.InTopics(JsonDocument.Parse("""{"topics":["bots"]}""").RootElement));
    }
}
