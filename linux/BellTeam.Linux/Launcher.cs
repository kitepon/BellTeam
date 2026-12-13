using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.ApplicationLifetimes;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux;

// What windows/BellTeam.App/App.xaml.cs OnStartup does: the single window.
internal static partial class Launcher
{
    public const string Usage = "引数は --configure <URL> のいずれかです。";
    public static bool IsKnown(string[] args) => args is [] or ["--configure", _];

    public static void Start(IClassicDesktopStyleApplicationLifetime desktop)
    {
        Avalonia.Threading.Dispatcher.UIThread.Post(() => _ = RunAsync(desktop));
    }

    private static SingleInstance? instance;
    private static async Task RunAsync(IClassicDesktopStyleApplicationLifetime desktop)
    {
        var args = desktop.Args ?? [];
        try
        {
            if (args is []) await RunWindowAsync(desktop); else throw new ArgumentException(Usage);
        }
        catch (Exception error)
        {
            // Unattended runs report through the exit code and standard error.
            Console.Error.WriteLine(error.ToString());
            desktop.Shutdown(1);
        }
    }

    private static async Task RunWindowAsync(IClassicDesktopStyleApplicationLifetime desktop)
    {
        MainWindow? main = null;
        instance = new SingleInstance(() => Dispatcher.UIThread.Post(() => main?.Raise()));
        if (!instance.IsPrimary) { desktop.Shutdown(0); return; }
        SettingsWindow.AccountEntry = (origin, token) => new StackPanel
        {
            Spacing = 12,
            Children = { new LinuxAccountCard(token), LinuxAccountStore.CreateRoleCard(origin, token) },
        };
        ISessionTokenStore tokens = new FileSessionTokenStore(SettingsStore.UserDirectory);
        var access = new DesktopAccessSession(SettingsStore.UserDirectory);   // F11: the Cloudflare Access login kept between launches
        // Desktop notifications: default off, only while the app runs; a click opens the conversation (or the Update sheet) in the window.
        var notifications = new DesktopNotifications(new FreedesktopNotificationSink(), new SettingsStore(SettingsStore.UserDirectory), (server, target) => Dispatcher.UIThread.Post(() => _ = main!.OpenNotificationAsync(server, target)));
        // Every text is built when its screen is built, so a language chosen in Settings (AppLanguage.Apply) opens a new window and workspace (new API clients, so the server answers in the new language) over the old ones, then comes back to the display page.
        var swapping = false;
        MainWindow Open()
        {
            var workspace = new LinuxWorkspace(origin => new BellApi(origin, cookies: access.Cookies) { SessionToken = tokens.Load(origin) }, access.PrepareAsync);
            var window = new MainWindow(workspace, notifications: notifications, tokens: tokens, access: access);
            window.Closed += (_, _) => { workspace.Dispose(); if (!swapping) instance!.Dispose(); };
            main = window; desktop.MainWindow = window;
            return window;
        }
        main = Open();
        AppLanguage.Changed += () => Dispatcher.UIThread.Post(async () =>
        {
            var old = main!; swapping = true; desktop.ShutdownMode = ShutdownMode.OnExplicitShutdown;
            old.Close();   // saves the placement; the new window reads it
            swapping = false;
            var next = Open(); next.Show(); desktop.ShutdownMode = ShutdownMode.OnLastWindowClose;
            try { await next.StartAfterAccountAsync(new SettingsStore(SettingsStore.UserDirectory).Load().ServerUrl); next.ShowSettings(SettingsPage.Display); }
            catch (Exception error) { Console.Error.WriteLine(error.ToString()); }
        });
        // The window is already gone here, so the bus calls that close the open notifications get a few seconds before the process ends.
        desktop.Exit += (_, _) =>
        {
            try { if (!notifications.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(3))) Console.Error.WriteLine("通知の終了処理が時間内に終わりませんでした。"); }
            catch (Exception error) { Console.Error.WriteLine("通知の終了処理を完了できませんでした。" + error.Message); }
        };
        main.Show();
        var settings = new SettingsStore(SettingsStore.UserDirectory).Load();
        await main.StartAfterAccountAsync(settings.ServerUrl);
    }
}
