using BellTeam.Core;

namespace BellTeam.Linux.Tests;

public sealed class RejectedAddTests
{
    [Theory]
    [InlineData("time_off")] [InlineData("add_used")] [InlineData("add_invalid")] [InlineData("add_not_yours")] [InlineData("signer_not_parent")]
    public void A_dead_add_is_dropped_and_names_its_reason(string code)
    {
        Assert.True(LocalFormText.AddIsDead(code));
        Assert.NotEqual(LocalFormText.Failure("anything_else"), LocalFormText.Failure(code));
    }

    [Theory]
    [InlineData("request_failed")] [InlineData("internal")] [InlineData("not_signed_in")]
    public void Other_failures_keep_the_add(string code) => Assert.False(LocalFormText.AddIsDead(code));
}
