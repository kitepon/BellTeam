using System.Windows.Media;
using System.Windows.Media.Imaging;
using BellTeam.App;

namespace BellTeam.Tests;

// The accent store is one per app: run alone, or other tests' workspaces reset it meanwhile.
[CollectionDefinition(nameof(MemberAccentTests), DisableParallelization = true)]
public sealed class MemberAccentCollection;

[Collection(nameof(MemberAccentTests))]
public sealed class MemberAccentTests
{
    private static Task<BitmapSource> Solid(byte red, byte green, byte blue)
    {
        var pixels = Enumerable.Range(0, 16).SelectMany(_ => new byte[] { blue, green, red, 255 }).ToArray();
        return Task.FromResult(BitmapSource.Create(4, 4, 96, 96, PixelFormats.Bgra32, null, pixels, 16));
    }

    [Fact]
    public void AMemberIsColouredByTheAvatarAndByTheThemeOnlyWithoutOne()
    {
        const string origin = "https://accent.test/";
        var theme = BellColors.Accent("rose");
        Assert.Equal(theme, MemberAccent.Of("a", "rose"));
        MemberAccent.Refresh(origin, [("a", "u1")], _ => Solid(0x30, 0x60, 0xE0));
        var blue = MemberAccent.Of("a", "rose");
        Assert.True(blue.B > blue.R);
        // A new picture that cannot be read keeps the colour shown; a grey one falls back to the theme.
        MemberAccent.Refresh(origin, [("a", "u2")], _ => Task.FromException<BitmapSource>(new System.IO.IOException()));
        Assert.Equal(blue, MemberAccent.Of("a", "rose"));
        MemberAccent.Refresh(origin, [("a", "u3")], _ => Solid(0x80, 0x80, 0x80));
        Assert.Equal(theme, MemberAccent.Of("a", "rose"));
        MemberAccent.Refresh(origin, [("a", "u4")], _ => Solid(0x30, 0x60, 0xE0));
        MemberAccent.Refresh(origin, [("a", null)], _ => throw new InvalidOperationException());
        Assert.Equal(theme, MemberAccent.Of("a", "rose"));
    }

    [Theory]
    [InlineData("rose")]
    [InlineData("sky")]
    [InlineData("amber")]
    [InlineData("mint")]
    public void AccentTextReadsAt45OnItsOwnTint(string name)
    {
        var accent = BellColors.Accent(name);
        static byte Over(byte top, byte bottom) => (byte)Math.Round((top * 46 + bottom * 209) / 255.0);
        var surface = Color.FromRgb(Over(accent.R, 0xF1), Over(accent.G, 0xEC), Over(accent.B, 0xFF));
        Assert.True(MemberAccent.Contrast(surface, MemberAccent.Ink(accent)) >= 4.5);
    }
}
