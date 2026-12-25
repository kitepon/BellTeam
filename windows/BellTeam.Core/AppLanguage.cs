using System.Globalization;

namespace BellTeam.Core;

// The in-app language choice (Settings): null = follow the OS. Locale ids are config/i18n-locales.json ids, shown by their own names (autonyms).
// A choice applies at once: Apply sets the culture, then Changed asks each host to rebuild its screens (UI texts are built once, when a screen is built), and every API client made after it carries the choice as Accept-Language.
public static class AppLanguage
{
    public sealed record Choice(string Id, string Autonym);

    public static readonly Choice[] Choices =
    [
        new("ja", "日本語"),
        new("en", "English"),
        new("zh-Hans", "简体中文"),
        new("zh-Hant", "繁體中文"),
        new("ko", "한국어"),
        new("es", "Español (España)"),
        new("es-419", "Español (Latinoamérica)"),
        new("fr", "Français"),
        new("fr-CA", "Français (Canada)"),
        new("de", "Deutsch"),
        new("it", "Italiano"),
        new("pt-BR", "Português (Brasil)"),
        new("pt-PT", "Português (Portugal)"),
        new("nl", "Nederlands"),
        new("ru", "Русский"),
        new("uk", "Українська"),
        new("pl", "Polski"),
        new("tr", "Türkçe"),
        new("vi", "Tiếng Việt"),
        new("th", "ไทย"),
        new("id", "Bahasa Indonesia"),
        new("ms", "Bahasa Melayu"),
        new("hi", "हिन्दी"),
        new("bn", "বাংলা"),
        new("ta", "தமிழ்"),
        new("te", "తెలుగు"),
        new("mr", "मराठी"),
        new("gu", "ગુજરાતી"),
        new("kn", "ಕನ್ನಡ"),
        new("ml", "മലയാളം"),
        new("pa", "ਪੰਜਾਬੀ"),
        new("ca", "Català"),
        new("cs", "Čeština"),
        new("da", "Dansk"),
        new("el", "Ελληνικά"),
        new("fi", "Suomi"),
        new("hr", "Hrvatski"),
        new("hu", "Magyar"),
        new("nb", "Norsk bokmål"),
        new("ro", "Română"),
        new("sk", "Slovenčina"),
        new("sl", "Slovenščina"),
        new("sv", "Svenska"),
    ];

    private static readonly CultureInfo Os = CultureInfo.CurrentUICulture;

    // The id in force; null when the OS language is followed.
    public static string? Current { get; private set; }

    // Raised on the calling thread after Apply; a host rebuilds what it drew.
    public static event Action? Changed;

    public static void Start(string? id)
    {
        if (id is not null && Choices.All(choice => choice.Id != id)) throw new ArgumentException("unknown language " + id, nameof(id));
        Current = id;
        var culture = id is null ? Os : CultureInfo.GetCultureInfo(id);
        CultureInfo.DefaultThreadCurrentUICulture = id is null ? null : culture; CultureInfo.CurrentUICulture = culture;
    }

    // The server installation guide exists in Japanese and English only: the embedded document and product.json's address of it.
    private static bool ReadsJapanese => CultureInfo.CurrentUICulture.Name.Length == 0 || CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "ja";
    public static string ServerGuideDocument => ReadsJapanese ? "server-installation.md" : "server-installation.en.md";
    public static string ServerGuideUrlKey => ReadsJapanese ? "serverGuideUrl" : "serverGuideUrlEn";

    // A choice made while the app runs: no restart.
    public static void Apply(string? id) { Start(id); Changed?.Invoke(); }
}

// A text object built once per language: the same object until the language changes (a static field would keep the language of the first read).
public sealed class PerLanguage<T>(Func<T> build)
{
    private T? value; private string? built;
    public T Value { get { var id = CultureInfo.CurrentUICulture.Name; if (built != id) { value = build(); built = id; } return value!; } }
}
