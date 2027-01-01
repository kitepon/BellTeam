using Avalonia.Controls;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.Layout;
using Avalonia.Markup.Xaml.Styling;
using Avalonia.Styling;
using Avalonia.Themes.Fluent;
using BellTeam.Core;

namespace BellTeam.Android;

public sealed class App : Avalonia.Application
{
    public override void Initialize()
    {
        // The saved in-app language applies before the shell is built (the shell is built before MainActivity.OnCreate runs); a broken settings file leaves the OS language (the settings page shows the reason).
        try { AppLanguage.Start(new SettingsStore(SettingsStore.UserDirectory).Load().Language); } catch (Exception error) when (error is IOException or System.Text.Json.JsonException or InvalidDataException or ArgumentException) { Console.Error.WriteLine(error.Message); }
        BellTeam.Linux.DropDownGestures.Install();
        RequestedThemeVariant = ThemeVariant.Light;
        Styles.Add(new FluentTheme());
        Styles.Add(new StyleInclude(new Uri("avares://BellTeam/")) { Source = new Uri("avares://BellTeam/Theme.axaml") });
    }
    public override void OnFrameworkInitializationCompleted()
    {
        if (ApplicationLifetime is ISingleViewApplicationLifetime single)
        {
            // The shell sits in a host so a language chosen in Settings can swap it at once (the lifetime does not redraw a main view that is set again): every text is built once, so the shell is built again under the new culture.
            var host = new ContentControl { Content = new PhoneShell(), HorizontalContentAlignment = HorizontalAlignment.Stretch, VerticalContentAlignment = VerticalAlignment.Stretch };
            single.MainView = host;
            AppLanguage.Changed += () => Avalonia.Threading.Dispatcher.UIThread.Post(() => { var old = (PhoneShell)host.Content!; host.Content = new PhoneShell(reopenSettings: true); old.Retire(); });
        }
        base.OnFrameworkInitializationCompleted();
    }
}
