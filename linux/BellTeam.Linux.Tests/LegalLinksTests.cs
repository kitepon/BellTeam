using System.Globalization;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.LogicalTree;

namespace BellTeam.Linux.Tests;

public sealed class LegalLinksTests
{
    // Terms, privacy and support follow the language the app shows: Japanese pages for ja, English ones for the rest.
    [Theory]
    [InlineData("ja", "https://kitepon.dev/")]
    [InlineData("en", "https://kitepon.dev/en/")]
    [InlineData("de", "https://kitepon.dev/en/")]
    public Task TheAccountCardOpensThePagesInTheAppsLanguage(string language, string site) => Ui.Run(() =>
    {
        var before = CultureInfo.CurrentUICulture; var opener = ExternalLink.Opener;
        var opened = new List<string>();
        try
        {
            CultureInfo.CurrentUICulture = CultureInfo.GetCultureInfo(language);
            ExternalLink.Opener = uri => opened.Add(uri.AbsoluteUri);
            var card = new LinuxAccountCard(CancellationToken.None, firstScreen: true);
            string[] labels = [LinuxStrings.SettingsPages_About_Terms, LinuxStrings.SettingsPages_BillingPage_3, LinuxStrings.SettingsPages_BillingPage_4];
            foreach (var label in labels)
                card.GetLogicalDescendants().OfType<Button>().Single(button => Equals(button.Content, label)).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Assert.Equal([site + "apps/bellteam/terms/", site + "apps/bellteam/privacy/", site + "support/"], opened);
        }
        finally { CultureInfo.CurrentUICulture = before; ExternalLink.Opener = opener; }
        return Task.CompletedTask;
    });
}
