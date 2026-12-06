namespace BellTeam.Linux;

public sealed class MessageLeadTests
{
    [Theory]
    [InlineData("one line", "one line", "")]
    [InlineData("first\n\nsecond\n\n- a\n- b", "first", "second\n\n- a\n- b")]
    [InlineData("two\nlines\n\nrest", "two\nlines", "rest")]
    [InlineData("- a\n- b\n\ntail", "", "- a\n- b\n\ntail")]
    [InlineData("intro\n- a\n- b", "", "intro\n- a\n- b")]
    [InlineData("```\ncode\n\nmore\n```", "", "```\ncode\n\nmore\n```")]
    [InlineData("# Title\n\nbody", "", "# Title\n\nbody")]
    [InlineData("a\r\n\r\nb", "a", "b")]
    public void OnlyAPlainFirstParagraphMovesBesideTheAvatar(string text, string lead, string rest)
        => Assert.Equal((lead, rest), MessageCard.SplitLead(text));
}
