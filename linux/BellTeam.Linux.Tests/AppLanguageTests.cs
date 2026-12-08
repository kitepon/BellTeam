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

    [Fact]
    public async Task AChosenLanguageIsSentAsAcceptLanguageAndTheOsLanguageSendsNone()
    {
        var echo = new Echo();
        try
        {
            AppLanguage.Start("ja");
            using (var api = new BellApi(new Uri("http://localhost/"), echo)) await api.GetAsync<JsonElement>("/x");
            Assert.Equal("ja", echo.Header);
            AppLanguage.Start(null);
            using (var api = new BellApi(new Uri("http://localhost/"), echo)) await api.GetAsync<JsonElement>("/x");
            Assert.Equal("", echo.Header);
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
            Press("Deutsch"); Assert.Equal("de", store.Load().Language);
            Press(LinuxStrings.Language_System); Assert.Null(store.Load().Language);
        }
        finally { Directory.Delete(directory, true); }
        await Task.CompletedTask;
    });
}
