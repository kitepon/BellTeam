using System.Globalization;
using System.Text.Json;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

public class OpenCodeFailureTests
{
    private static TimelineMessage Row(string code) => JsonSerializer.Deserialize<TimelineMessage>(
        $$"""{"id":"a:1","at":"2026-12-31T00:00:00Z","kind":"interim","message":"サーバーの文"{{code}}}""", BellApi.Json)!;

    [Fact]
    public void AKnownCodeReadsInTheAppsLanguageAndAnythingElseKeepsTheServersText()
    {
        var before = CultureInfo.CurrentUICulture;
        try
        {
            CultureInfo.CurrentUICulture = CultureInfo.GetCultureInfo("en");
            var row = Row(""","code":"OPENCODE_TRIAL_ENDED" """);
            Assert.Equal("The trial period has ended. Switch to another AI or model.", row.Message);
            Assert.Equal(row.Message, row.QuoteText);
            Assert.Equal(row.Message, (row with { Id = "a:2" }).Message);
            foreach (var code in new[] { "TRIAL_ENDED", "ALLOWANCE_USED", "SIGN_IN_EXPIRED", "NOT_SIGNED_IN", "CREDIT_USED", "KEY_PROBLEM", "RATE_LIMITED", "CREDIT_OFF" })
                Assert.DoesNotContain("{0}", OpenCodeFailure.Text("OPENCODE_" + code)!);
            Assert.Equal("サーバーの文", Row("").Message);
            Assert.Equal("サーバーの文", Row(""","code":"SOMETHING_ELSE" """).Message);
        }
        finally { CultureInfo.CurrentUICulture = before; }
    }
}
