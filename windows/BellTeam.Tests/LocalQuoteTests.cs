using BellTeam.Core;

namespace BellTeam.Tests;

// The same cases as test/quote-plain.test.mjs: a quote reads the same while written and after it is sent.
public sealed class LocalQuoteTests
{
    [Theory]
    [InlineData("**太字**と*斜体*と__下線__と_斜体2_と~~消す~~", "太字と斜体と下線と斜体2と消す")]
    [InlineData("`code` と ``double``", "code と double")]
    [InlineData("```js\nconst a = 1\n```\n続き", "const a = 1\n続き")]
    [InlineData("# 見出し\n## 小見出し", "見出し\n小見出し")]
    [InlineData("> 引用\n>> 二重", "引用\n二重")]
    [InlineData("- 項目1\n* 項目2\n+ 項目3\n1. 番号\n2) 番号2", "項目1\n項目2\n項目3\n番号\n番号2")]
    [InlineData("[リンク](https://example.com/a_b) と ![図](x.png)", "リンク と 図")]
    [InlineData("file_name_here と 2*3*4 と a * b", "file_name_here と 2*3*4 と a * b")]
    [InlineData("ログインね。\n\n**GoogleとAppleのログイ", "ログインね。\n\nGoogleとAppleのログイ")]
    [InlineData("説明が出るの。\n**Android", "説明が出るの。\nAndroid")]
    [InlineData("途中から太字になる**ところ", "途中から太字になるところ")]
    [InlineData("太字の終わりまで**", "太字の終わりまで")]
    [InlineData("~~消す途中", "消す途中")]
    [InlineData("\n*斜体の途中", "\n斜体の途中")]
    [InlineData("2**3 と a__b と x_y_z", "2**3 と a__b と x_y_z")]
    [InlineData("rg *.mjs を探す", "rg *.mjs を探す")]
    [InlineData("def f(**kwargs)", "def f(**kwargs)")]
    [InlineData("src/**/*.js を探す", "src/**/*.js を探す")]
    [InlineData("dir/**", "dir/**")]
    public void PlainQuoteMatchesTheServer(string raw, string shown) => Assert.Equal(shown, TextContent.PlainQuote(raw));

    [Fact]
    public void WholeMessageAndSelectedPartShowNoMarksAndTheSelectionStaysExact()
    {
        var message = new TimelineMessage { Id = "m1", At = default, Message = "Scheduled check: **all green**" };
        Assert.Equal("Scheduled check: all green", ReplyReference.Local(message, "x").Text);
        var selection = new QuoteSelection("**all green**");
        Assert.Equal("all green", ReplyReference.Local(message, "x", selection).Text);
        Assert.Equal("**all green**", selection.Text);
    }
}
