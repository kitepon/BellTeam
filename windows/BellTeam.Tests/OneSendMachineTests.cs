using BellTeam.Core;

using BellTeam.App;

// one-send.machine.json through OneSend.
public sealed class OneSendMachineTests
{
    [Fact]
    public void SendsUntilTheAnswerAndIgnoresWhatDoesNotApply()
    {
        var post = new OneSend();
        post.End();
        Assert.False(post.Sending);
        post.Begin(); post.Begin();
        Assert.True(post.Sending);
        post.End();
        Assert.False(post.Sending);
    }
}
