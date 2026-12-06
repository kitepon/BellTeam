using System.Text.Json;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

public sealed class MemoryBudgetTests
{
    [Fact]
    public void ReadReturnsNullWhenServerPredatesMemoryBudget()
    {
        using var doc = JsonDocument.Parse("""{"settings":[]}""");
        Assert.Null(MemoryBudgetRecord.Read(doc.RootElement));
    }

    [Fact]
    public void ReadAndUpdateBodyPreserveExplicitNullsAndValues()
    {
        using var doc = JsonDocument.Parse("""{"settings":[],"memoryBudget":{"revision":null,"settings":{"limitGb":null,"softPercent":55,"holdPercent":70,"idleMinutes":10}}}""");
        var record = MemoryBudgetRecord.Read(doc.RootElement);
        Assert.NotNull(record);
        Assert.Null(record!.Revision);
        Assert.Equal(MemoryBudgetValues.Defaults, record.Settings);

        var body = record.UpdateBody(new MemoryBudgetValues(48, 60, 80, 15));
        Assert.True(body.ContainsKey("expectedRevision"));
        Assert.Null(body["expectedRevision"]);
        Assert.Equal(48.0, body["limitGb"]);
        Assert.Equal(60, body["softPercent"]);
        Assert.Equal(80, body["holdPercent"]);
        Assert.Equal(15, body["idleMinutes"]);
    }

    [Fact]
    public void DeserializesContainerMemoryInfoResponse()
    {
        var json = """{"container":{"supported":true,"reason":null,"hostTotalBytes":68719476736,"containerLimitBytes":21474836480,"configuredMemLimit":"20g","minGb":4,"maxGb":60,"operation":null}}""";
        var response = JsonSerializer.Deserialize<ContainerMemoryInfoResponse>(json, BellApi.Json);
        Assert.NotNull(response);
        Assert.True(response!.Container.Supported);
        Assert.Equal(4, response.Container.MinGb);
        Assert.Equal(60, response.Container.MaxGb);
        Assert.Equal("20g", response.Container.ConfiguredMemLimit);
    }
}
