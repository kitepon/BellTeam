using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using BellTeam.Core;

namespace BellTeam.App;

// The in-app language (Owner 2026-12-09): "" follows the OS; otherwise one id of config/i18n-locales.json (dotnet ids), shown by its own name.
// It lives in its own file, not in LocalSettings (Core is shared with Linux). A choice changes the UI language and Accept-Language at once (MainShell rebuilds the windows).
internal static class AppLanguage
{
    public static readonly (string Id, string Name)[] Choices =
    [
        ("ja", "日本語"),
        ("en", "English"),
        ("zh-Hans", "简体中文"),
        ("zh-Hant", "繁體中文"),
        ("ko", "한국어"),
        ("es", "Español (España)"),
        ("es-419", "Español (Latinoamérica)"),
        ("fr", "Français"),
        ("fr-CA", "Français (Canada)"),
        ("de", "Deutsch"),
        ("it", "Italiano"),
        ("pt-BR", "Português (Brasil)"),
        ("pt-PT", "Português (Portugal)"),
        ("nl", "Nederlands"),
        ("ru", "Русский"),
        ("uk", "Українська"),
        ("pl", "Polski"),
        ("tr", "Türkçe"),
        ("vi", "Tiếng Việt"),
        ("th", "ไทย"),
        ("id", "Bahasa Indonesia"),
        ("ms", "Bahasa Melayu"),
        ("hi", "हिन्दी"),
        ("bn", "বাংলা"),
        ("ta", "தமிழ்"),
        ("te", "తెలుగు"),
        ("mr", "मराठी"),
        ("gu", "ગુજરાતી"),
        ("kn", "ಕನ್ನಡ"),
        ("ml", "മലയാളം"),
        ("pa", "ਪੰਜਾਬੀ"),
        ("ca", "Català"),
        ("cs", "Čeština"),
        ("da", "Dansk"),
        ("el", "Ελληνικά"),
        ("fi", "Suomi"),
        ("hr", "Hrvatski"),
        ("hu", "Magyar"),
        ("nb", "Norsk bokmål"),
        ("ro", "Română"),
        ("sk", "Slovenčina"),
        ("sl", "Slovenščina"),
        ("sv", "Svenska")
    ];
    public static string Directory { get; set; } = SettingsStore.UserDirectory;
    public static string Current { get; private set; } = "";
    // The UI language the process started with: what "System" returns to after another language was chosen.
    private static readonly CultureInfo SystemCulture = CultureInfo.CurrentUICulture;
    private static string FilePath => Path.Combine(Directory, "language.txt");

    // shortcut: an id no longer in Choices reads as System, upgrade if a language is ever withdrawn and the Owner must be told.
    public static string Stored()
    {
        var id = File.Exists(FilePath) ? File.ReadAllText(FilePath).Trim() : "";
        return Choices.Any(choice => choice.Id == id) ? id : "";
    }
    public static void Load()
    {
        Current = Stored();
        if (Current.Length != 0) SetCulture();
    }
    // A choice made while the app runs: stored, and the UI language changes at once (the caller then rebuilds the windows, MainShell).
    public static void Apply(string id) { Save(id); SetCulture(); }
    private static void SetCulture() => CultureInfo.DefaultThreadCurrentUICulture = CultureInfo.CurrentUICulture = Current.Length == 0 ? SystemCulture : CultureInfo.GetCultureInfo(Current);
    public static void Save(string id)
    {
        if (id.Length != 0 && Choices.All(choice => choice.Id != id)) throw new ArgumentException(id, nameof(id));
        System.IO.Directory.CreateDirectory(Directory);
        File.WriteAllText(FilePath, id); Current = id;
    }

    public static HttpMessageHandler Wrap(HttpMessageHandler inner) => new AcceptLanguageHandler(inner);
    public static BellApi Api(Uri origin, CookieContainer? cookies = null, string? sessionToken = null) => new(origin, new AcceptLanguageHandler(new HttpClientHandler { AllowAutoRedirect = false, CookieContainer = cookies ?? new CookieContainer() })) { SessionToken = sessionToken };

    private sealed class AcceptLanguageHandler(HttpMessageHandler inner) : DelegatingHandler(inner)
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            if (Current.Length != 0) { request.Headers.AcceptLanguage.Clear(); request.Headers.AcceptLanguage.ParseAdd(Current); }
            return base.SendAsync(request, token);
        }
    }
}
