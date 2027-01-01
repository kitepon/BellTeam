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
            Assert.Equal("This Google account can't use Ultra trial models. You don't have Google AI Ultra, or your trial has ended. Switch to an API key model or another AI.", row.Message);
            Assert.Equal(row.Message, row.QuoteText);
            Assert.Equal(row.Message, (row with { Id = "a:2" }).Message);
            foreach (var code in new[] { "PLAN_NOT_ELIGIBLE", "ALLOWANCE_USED", "SIGN_IN_EXPIRED", "NOT_SIGNED_IN", "API_LIMIT_USED", "API_KEY_PROBLEM", "RATE_LIMITED", "API_KEY_OFF" })
                Assert.DoesNotContain("{0}", OpenCodeFailure.Text("OPENCODE_" + code)!);
            // Rows saved under the four earlier names read like their new ones.
            foreach (var (was, now) in new[] { ("TRIAL_ENDED", "PLAN_NOT_ELIGIBLE"), ("CREDIT_USED", "API_LIMIT_USED"), ("KEY_PROBLEM", "API_KEY_PROBLEM"), ("CREDIT_OFF", "API_KEY_OFF") })
                Assert.Equal(OpenCodeFailure.Text("OPENCODE_" + now), OpenCodeFailure.Text("OPENCODE_" + was));
            Assert.Equal("サーバーの文", Row("").Message);
            Assert.Equal("サーバーの文", Row(""","code":"SOMETHING_ELSE" """).Message);
        }
        finally { CultureInfo.CurrentUICulture = before; }
    }
}
