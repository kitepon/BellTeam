using System.Globalization;
using Avalonia.Media;
using Avalonia.Media.Fonts;

namespace BellTeam.Android;

/// <summary>
/// Android lists Noto Sans CJK under languages, not under a family name, and Avalonia's by-character match answers from its
/// cache whatever the language, so regular-weight Japanese came out as boxes (AvaloniaUI/Avalonia#18199). The platform's own
/// CJK face is kept under one family, which the app names as its first fallback.
/// </summary>
internal sealed class AndroidCjkFonts : FontCollectionBase
{
    private const string Name = "BellCjk";
    public override Uri Key { get; } = new("fonts:" + Name);
    public static FontFamily Family { get; } = new("fonts:" + Name + "#" + Name);

    // shortcut: the faces follow the language at start-up (Han shapes only differ after an in-app switch), gather again on AppLanguage.Changed if that is ever reported.
    public static void Register()
    {
        var culture = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName is "zh" or "ko" ? CultureInfo.CurrentUICulture : new CultureInfo("ja");
        var collection = new AndroidCjkFonts();
        // shortcut: one face, so CJK bold shows at the regular weight (Avalonia 12.1.6 keeps one face per cached family and does not apply the variable weight axis); revisit when Avalonia is updated.
        // A width no text uses is never cached, so Android is really asked.
        if (FontManager.Current.TryMatchCharacter('中', FontStyle.Normal, FontWeight.Normal, FontStretch.UltraCondensed, null, culture, out var match)
            && FontManager.Current.TryGetGlyphTypeface(match, out var face))
            collection.TryAddGlyphTypeface(Name, new FontCollectionKey(FontStyle.Normal, FontWeight.Normal, FontStretch.Normal), face);
        FontManager.Current.AddFontCollection(collection);
    }
}
