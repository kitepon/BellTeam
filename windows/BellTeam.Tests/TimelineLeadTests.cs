using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

public sealed class TimelineLeadTests
{
    [Theory]
    [InlineData("一行だけ", "一行だけ", "")]
    [InlineData("最初の段落\n続きの行\n\n次の段落\n- 項目", "最初の段落\n続きの行", "次の段落\n- 項目")]
    [InlineData("導入:\n- a\n- b", "導入:", "- a\n- b")]
    [InlineData("- a\n- b", "", "- a\n- b")]
    [InlineData("```\ncode\n```", "", "```\ncode\n```")]
    [InlineData("", "", "")]
    public void FirstParagraphSitsBesideTheAvatar(string text, string lead, string rest) => Assert.Equal((lead, rest), Timeline.SplitLead(text));
}
