using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

public sealed class SubscriptionTests
{
    [Fact]
    public void TheStateLinesFollowTheServerFlags()
    {
        var until = new DateTimeOffset(2026, 12, 17, 3, 0, 0, TimeSpan.Zero);
        Assert.Empty(SubscriptionText.StateLines(new SubscriptionState { Entitled = false, ValidUntil = until }));
        Assert.Equal([SubscriptionText.ValidUntil(until)], SubscriptionText.StateLines(new SubscriptionState { Entitled = true, ValidUntil = until, AutoRenewing = true }));
        Assert.Equal([SubscriptionText.ValidUntil(until), SubscriptionText.Trial], SubscriptionText.StateLines(new SubscriptionState { Entitled = true, ValidUntil = until, IsTrial = true }));
    }
}
