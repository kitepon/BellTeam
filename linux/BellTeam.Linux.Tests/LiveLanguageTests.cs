using System.Globalization;
using System.Text.RegularExpressions;
using Avalonia.Controls;
using Avalonia.VisualTree;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Linux;

// A language chosen in Settings applies at once (no restart) and leaves no Japanese behind in any other language.
public sealed class LiveLanguageTests
{
    // Kana and kanji; the katakana middle dot is punctuation and the zh catalogs are Chinese.
    private static readonly Regex Japanese = new(@"[\u3041-\u3096\u30A1-\u30FA\u30FC-\u30FF\u4E00-\u9FFF]");

    private static string Root() { var root = new DirectoryInfo(AppContext.BaseDirectory); while (!Directory.Exists(Path.Combine(root.FullName, "windows", "BellTeam.Core"))) root = root.Parent!; return root.FullName; }

    [Fact]
    public void NoCatalogOfAnotherLanguageHoldsJapanese()
    {
        var root = Root(); var found = new List<string>();
        foreach (var directory in new[] { "linux/BellTeam.Linux/Resources", "windows/BellTeam.Core/Resources", "android/BellTeam.Android/Text" })
            foreach (var file in Directory.GetFiles(Path.Combine(root, directory), "Strings.*.resx"))
            {
                if (Path.GetFileName(file).StartsWith("Strings.zh-", StringComparison.Ordinal)) continue;
                foreach (Match entry in Regex.Matches(File.ReadAllText(file), @"<data name=""([^""]+)""[^>]*><value>(.*?)</value>", RegexOptions.Singleline))
                    if (Japanese.IsMatch(entry.Groups[2].Value)) found.Add(Path.GetFileName(file) + " " + entry.Groups[1].Value);
            }
        Assert.Empty(found);
    }

    private static IEnumerable<string> Texts(Window window) => window.GetVisualDescendants().OfType<TextBlock>().Select(block => block.Text ?? "").Where(text => text.Length != 0);

    [Fact]
    public Task ASwitchToEnglishRebuildsTheWindowWithoutJapanese() => Ui.Run(async () =>
    {
        try
        {
            AppLanguage.Apply("ja");
            using var before = new LinuxWorkspace(); before.LoadPreview();
            var old = new MainWindow(before, persistPlacement: false); old.Show();
            Assert.Contains(Texts(old), text => Japanese.IsMatch(text));   // the check can see Japanese
            old.Close();

            AppLanguage.Apply("en");   // what the Settings picker does; the host builds the window again
            Assert.Equal("Language", LinuxStrings.Language_Heading);
            using var after = new LinuxWorkspace(); after.LoadPreview();
            var window = new MainWindow(after, persistPlacement: false); window.Show();
            Assert.DoesNotContain(Texts(window), text => Japanese.IsMatch(text));
            window.Close();
            Assert.Equal("Change photo", LinuxStrings.AvatarEditor_ChangePhoto);
            Assert.DoesNotMatch(Japanese, Timeline.StatusText("failed"));
        }
        finally { AppLanguage.Start(null); }
        await Task.CompletedTask;
    });

    // The Owner's check: switch to English while the app runs and open every settings page of the rebuilt window; nothing Japanese is left (the picker's own-name rows excepted).
    [Fact]
    public Task EverySettingsPageIsEnglishAfterTheSwitch() => Ui.Run(async () =>
    {
        try
        {
            AppLanguage.Apply("ja");
            AppLanguage.Apply("en");
            using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new FakeServer()));
            await workspace.ConnectAsync("http://localhost", listen: false);
            var window = new MainWindow(workspace, persistPlacement: false); window.Show();
            var autonyms = AppLanguage.Choices.Select(choice => choice.Autonym).Concat(["ベル", "ベ", "利用者", "利"]).ToHashSet();   // the fake server's own names are data, not app text
            foreach (var page in Enum.GetValues<SettingsPage>())
            {
                window.ShowSettings(page); Assert.NotNull(window.SettingsPageWindow);   // the page really opened
                try { await window.PageReady; } catch (Exception) { /* a page whose server read the fake refuses still draws its own words */ }
                Avalonia.Threading.Dispatcher.UIThread.RunJobs();
                var leftover = Texts(window).Where(text => !autonyms.Contains(text) && Japanese.IsMatch(text)).ToArray();
                Assert.True(leftover.Length == 0, page + ": " + string.Join(" | ", leftover));
            }
            window.Close();
        }
        finally { AppLanguage.Start(null); }
    });

    [Fact]
    public void StaticTextsFollowTheLanguage()
    {
        try
        {
            AppLanguage.Start("ja"); var ja = StopNotice.Sent; Assert.Same(ja, StopNotice.Sent);
            AppLanguage.Start("en"); Assert.NotEqual(ja.Message, StopNotice.Sent.Message); Assert.Same(StopNotice.Sent, StopNotice.Sent);
            Assert.DoesNotMatch(Japanese, HarnessRowState.Checking.Title); Assert.Same(HarnessRowState.Checking, HarnessRowState.Checking);
        }
        finally { AppLanguage.Start(null); }
    }
}
