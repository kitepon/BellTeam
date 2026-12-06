namespace BellTeam.Linux;

public sealed class UserErrorTests
{
    [Fact]
    public void JapaneseTextPassesAndEnglishNetErrorsBecomeOnePlainSentence()
    {
        Assert.Equal("保存できませんでした。", UserError.Text(new InvalidOperationException("保存できませんでした。")));
        Assert.Equal(LinuxStrings.Audit_GenericError, UserError.Text(new System.Net.Http.HttpRequestException("No such host is known.")));
    }
}
