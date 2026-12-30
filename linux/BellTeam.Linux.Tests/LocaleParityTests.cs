using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;

namespace BellTeam.Linux;

// i18n step 2 guard: every locale in config/i18n-locales.json has a satellite catalog next to each ja Strings.resx with the same keys and the same {n} placeholders and URLs.
public class LocaleParityTests
{
    private static readonly string[] Catalogs = ["windows/BellTeam.Core/Resources", "windows/BellTeam.App/Resources", "linux/BellTeam.Linux/Resources", "android/BellTeam.Android/Text"];
    private static readonly Regex Token = new(@"\{\d+(?:[:,][^}]*)?\}|https?://[\w./:%?&=#~+-]+");

    private static string RepoRoot()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
            if (File.Exists(Path.Combine(dir.FullName, "config", "i18n-locales.json"))) return dir.FullName;
        throw new DirectoryNotFoundException("repository root not found from " + AppContext.BaseDirectory);
    }

    private static Dictionary<string, string> Load(string path) =>
        XDocument.Load(path).Root!.Elements("data").ToDictionary(e => (string)e.Attribute("name")!, e => (string)e.Element("value")!);

    private static string Tokens(string s) => string.Join("\u0001", Token.Matches(s).Select(m => m.Value).Order(StringComparer.Ordinal));

    [Fact]
    public void EveryLocaleHasEveryKeyWithTheSamePlaceholders()
    {
        var root = RepoRoot();
        using var config = JsonDocument.Parse(File.ReadAllText(Path.Combine(root, "config", "i18n-locales.json")));
        var locales = config.RootElement.GetProperty("locales").EnumerateArray().Select(l => l.GetProperty("dotnet").GetString()!).Where(id => id != "ja").ToList();
        Assert.Equal(42, locales.Count);
        var problems = new List<string>();
        foreach (var dir in Catalogs)
        {
            var source = Load(Path.Combine(root, dir, "Strings.resx"));
            foreach (var id in locales)
            {
                var path = Path.Combine(root, dir, "Strings." + id + ".resx");
                if (!File.Exists(path)) { problems.Add(dir + " missing " + id); continue; }
                var target = Load(path);
                foreach (var (key, ja) in source)
                    if (!target.TryGetValue(key, out var text) || text.Length == 0) problems.Add(dir + " " + id + " lacks " + key);
                    else if (Tokens(text) != Tokens(ja)) problems.Add(dir + " " + id + " placeholders differ in " + key);
                problems.AddRange(target.Keys.Except(source.Keys).Select(k => dir + " " + id + " has extra " + k));
            }
        }
        Assert.True(problems.Count == 0, string.Join("\n", problems.Take(30)));
    }

    // The quote bar is one text per language: the name has a place in it and never runs into a Latin word.
    [Fact]
    public void QuoteBarTextPlacesTheSenderInEveryLanguage()
    {
        var files = Directory.GetFiles(Path.Combine(RepoRoot(), "linux/BellTeam.Linux/Resources"), "Strings*.resx");
        Assert.Equal(43, files.Length);
        foreach (var file in files)
            foreach (var key in new[] { "MainWindow_UpdateQuoteBar_1", "MainWindow_UpdateQuoteBar_2" })
            {
                var text = Load(file)[key];
                Assert.True(text.Split("{0}").Length == 2 && !Regex.IsMatch(text, @"\{0\}[A-Za-z\u00C0-\u024F]|[A-Za-z\u00C0-\u024F]\{0\}"),
                    Path.GetFileName(file) + " " + key + ": " + text);
            }
    }
}
