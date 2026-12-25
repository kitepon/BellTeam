using System.Net;
using System.Text.Json;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.LogicalTree;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Linux;

// The in-app language picker: the offered ids are the supported locales, the choice is saved, and a chosen language rides every API call as Accept-Language.
public sealed class AppLanguageTests
{
    private sealed class Echo : HttpMessageHandler
    {
        public string? Header;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Header = request.Headers.AcceptLanguage.ToString();
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{}", System.Text.Encoding.UTF8, "application/json") });
        }
    }

    [Fact]
    public void TheChoicesAreExactlyTheSupportedLocales()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory); while (!File.Exists(Path.Combine(root.FullName, "config", "i18n-locales.json"))) root = root.Parent!;
        using var config = JsonDocument.Parse(File.ReadAllText(Path.Combine(root.FullName, "config", "i18n-locales.json")));
        Assert.Equal(config.RootElement.GetProperty("locales").EnumerateArray().Select(l => l.GetProperty("id").GetString()), AppLanguage.Choices.Select(c => c.Id));
        Assert.All(AppLanguage.Choices, c => Assert.NotEmpty(c.Autonym));
        Assert.Throws<ArgumentException>(() => AppLanguage.Start("xx-unknown"));
    }

    // MSBuild reads ".en" as a culture and would move the English guide into en/BellTeam.resources.dll, so a non-Japanese UI crashed on opening it.
    [Fact]
    public void TheEnglishServerGuideStaysInTheMainAssembly()
    {
        Assert.NotEmpty(EmbeddedAsset.Text("server-installation.en.md"));
        var root = new DirectoryInfo(AppContext.BaseDirectory); while (!File.Exists(Path.Combine(root.FullName, "config", "i18n-locales.json"))) root = root.Parent!;
        foreach (var project in new[] { "linux/BellTeam.Linux/BellTeam.Linux.csproj", "android/BellTeam.Android/BellTeam.Android.csproj" })   // Android has no test project
            Assert.Contains("LogicalName=\"server-installation.en.md\" WithCulture=\"false\"", File.ReadAllText(Path.Combine(root.FullName, project)));
    }

    [Fact]
    public async Task AReadCarriesTheChosenLanguageOrTheOsLanguage()
    {
        var echo = new Echo();
        try
        {
            AppLanguage.Start("ja");
            using (var api = new BellApi(new Uri("http://localhost/"), echo)) await api.GetAsync<JsonElement>("/x");
            Assert.Equal("ja", echo.Header);
            AppLanguage.Start(null);
            using (var api = new BellApi(new Uri("http://localhost/"), echo)) await api.GetAsync<JsonElement>("/x");
            Assert.Equal(System.Globalization.CultureInfo.CurrentUICulture.Name, echo.Header);
        }
        finally { AppLanguage.Start(null); }
    }

    [Fact]
    public async Task TheChoiceIsSavedAndTheSystemRowClearsIt() => await Ui.Run(async () =>
    {
        var directory = Path.Combine(Path.GetTempPath(), "lang-" + Guid.NewGuid()); var store = new SettingsStore(directory);
        try
        {
            var section = SettingsLanguage.Section(store);
            void Press(string name)
            {
                var row = section.GetLogicalDescendants().OfType<Grid>().Single(grid => Avalonia.Automation.AutomationProperties.GetName(grid) == name);
                row.RaiseEvent(new KeyEventArgs { RoutedEvent = InputElement.KeyDownEvent, Key = Key.Enter });
            }
            var system = LinuxStrings.Language_System; var applied = new List<string?>(); void Note() => applied.Add(AppLanguage.Current);
            AppLanguage.Changed += Note;
            try
            {
                Press("Deutsch"); Assert.Equal("de", store.Load().Language);
                Press(system); Assert.Null(store.Load().Language);
                await Avalonia.Threading.Dispatcher.UIThread.InvokeAsync(() => { }, Avalonia.Threading.DispatcherPriority.Background);
                Assert.Equal(new string?[] { "de", null }, applied);   // each press applies at once, no restart
            }
            finally { AppLanguage.Changed -= Note; AppLanguage.Start(null); }
        }
        finally { Directory.Delete(directory, true); }
        await Task.CompletedTask;
    });
}
