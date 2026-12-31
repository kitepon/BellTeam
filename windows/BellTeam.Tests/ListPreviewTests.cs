using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class ListPreviewTests
{
    [Theory]
    [InlineData("**Yes, search is fixed.**", "Yes, search is fixed.")]
    [InlineData("Use `npm test` in my_test_dir", "Use npm test in my_test_dir")]
    [InlineData("2 * 3 * 4", "2 * 3 * 4")]
    [InlineData("# Done\n- one\n- two", "Done one two")]
    [InlineData("[Docs](https://example.com)", "Docs")]
    [InlineData("**cut off", "**cut off")]
    [InlineData("*a* ~~b~~ ![chart](x.png)\r\n> quoted", "a b chart quoted")]
    [InlineData("1. first\n2. second", "first second")]
    [InlineData("- [x] shipped\n- [ ] next", "shipped next")]
    [InlineData("```sh\nls -la\n```", "ls -la")]
    [InlineData("see https://example.com/a_b and C:\\Users\\me\\a_b.txt <b>", "see https://example.com/a_b and C:\\Users\\me\\a_b.txt <b>")]
    [InlineData("| a | b |\n|---|---|\n| 1 | 2 |", "a b 1 2")]
    [InlineData("#", "#")]
    [InlineData("*", "*")]
    public void RoomPreviewDropsMarkdownMarks(string message, string shown) =>
        Assert.Equal(shown, new RecentMessage { Id = "m", At = default, Message = message }.Preview);
}
