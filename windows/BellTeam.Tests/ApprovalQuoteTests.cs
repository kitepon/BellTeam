using System.IO;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.Tests;

// approval-box-extension "Quote when opening the requester's chat": the shared cases every app's function is held to.
public sealed class ApprovalQuoteTests
{
    [Fact]
    public void QuoteIntoDraftFollowsTheContractCases()
    {
        using var cases = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "approvals-fixtures", "quote-cases.json")));
        foreach (var item in cases.RootElement.GetProperty("cases").EnumerateArray())
        {
            string Value(string name) => item.GetProperty(name).GetString()!;
            Assert.Equal((Value("name"), Value("expected")), (Value("name"), Approvals.QuoteIntoDraft(Value("draft"), Value("header"), Value("title"), Value("context"))));
        }
    }
}
