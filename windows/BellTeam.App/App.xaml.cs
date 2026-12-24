using System.IO;
using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using BellTeam.Core;

namespace BellTeam.App;

public partial class App : Application
{
    private SingleInstance? instance;
    // Loaded before the dispatcher runs: a culture set inside a dispatcher operation (OnStartup) does not hold for later input events, which then drew in the OS language.
    public App() => AppLanguage.Load();
    // Set by OnStartup once the real windows exist: rebuilds them in the language just chosen (null in the render and check seams).
    internal static Func<Task>? ReplaceMain { get; set; }
    protected override async void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);
        try
        {
            if (e.Args is ["--smoke-test", var address, var result])
            {
                Shutdown(await SmokeTest.RunAsync(address, result));
                return;
            }
            if (e.Args is ["--configure", var server])
            {
                var store = new SettingsStore(SettingsStore.UserDirectory);
                var configuration = store.Load(); var origin = ServerOrigin.Parse(server);
                if (configuration.ServerUrl is { } previous && previous != origin.AbsoluteUri) await new DesktopAccess().SignOutAsync();
                store.Save(configuration with { ServerUrl = origin.AbsoluteUri });
                Shutdown(0);
                return;
            }
            if (e.Args is ["--install-shortcut"])
            {
                DesktopShortcut.Create(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "BellTeam.lnk"), Environment.ProcessPath!); Shutdown(0); return;
            }
            if (e.Args.Length != 0) throw new ArgumentException(AppStrings.App_xaml_OnStartup_56);

            // Started by the Windows share sheet (sparse-package identity, scripts/register-windows-share-target.ps1): only the share window, no single-instance hand-over.
            if (e.Args.Length == 0 && await ShareActivation.ReadAsync() is { } shared)
            {
                var shareAccess = new DesktopAccess();
                var shareTokens = DpapiSessionTokenStore.Local;
                var shareWorkspace = new Workspace(origin => AppLanguage.Api(origin, shareAccess.Cookies, shareTokens.Load(origin)), shareAccess.RestoreAsync) { Paid = () => AccountStore.Paid is not null };
                var shareWindow = new ShareWindow(shareWorkspace, shared.Content, shared.Images, shared.Skipped) { SyncDevice = address => DeviceRegistration.SyncQuietlyAsync(address, shareAccess.Cookies), Completed = () => shared.Operation?.ReportCompleted() };
                shareWindow.Closed += (_, _) => { shareWorkspace.Dispose(); Shutdown(0); };
                MainWindow = shareWindow; shareWindow.Show();
                await shareWindow.ConnectAsync(new SettingsStore(SettingsStore.UserDirectory).Load().ServerUrl);
                return;
            }
            MainWindow? main = null;
            instance = new SingleInstance(() => Dispatcher.Invoke(() => { main!.WindowState = main.WindowState == WindowState.Minimized ? WindowState.Normal : main.WindowState; main.Show(); main.Activate(); }));
            if (!instance.IsPrimary) { Shutdown(0); return; }
            var access = new DesktopAccess();
            var tokens = DpapiSessionTokenStore.Local;
            var workspace = new Workspace(origin => AppLanguage.Api(origin, access.Cookies, tokens.Load(origin)), access.RestoreAsync) { Paid = () => AccountStore.Paid is not null };
            var notifications = new DesktopNotifications(new WindowsNotificationSink(), new SettingsStore(SettingsStore.UserDirectory), (server, target) => Dispatcher.BeginInvoke(() => _ = main!.OpenNotificationAsync(server, target)));
            var approvalBox = new ApprovalBoxDevice(SettingsStore.UserDirectory);
            // The window is made again when the language changes (MainShell); only the last one ends the app.
            MainWindow Create()
            {
                var created = new MainWindow(workspace, access: access, notifications: notifications, approvalBox: approvalBox, tokens: tokens);
                created.Closed += async (_, _) => { if (created.Reloading) return; workspace.Dispose(); try { await notifications.DisposeAsync(); } catch (Exception error) { MessageBox.Show(AppStrings.App_xaml_OnStartup_57(UserError.Text(error)), "BellTeam", MessageBoxButton.OK, MessageBoxImage.Error); } finally { Shutdown(); } };
                return created;
            }
            main = Create();
            MainWindow = main;
            ReplaceMain = async () => { try { main = await MainShell.ReplaceAsync(main!, Create, workspace.Server, SettingsPage.Display); } catch (Exception error) { MessageBox.Show(UserError.Text(error), "BellTeam", MessageBoxButton.OK, MessageBoxImage.Error); } };
            main.Show();
            var settings = new SettingsStore(SettingsStore.UserDirectory).Load();
            if (StartupRoute.Initial(settings.ServerUrl, AccountStore.Paid is not null) == StartupPhase.Account) main.ShowAccount(); else await main.ConnectAsync(settings.ServerUrl!);
        }
        catch (Exception error)
        {
            var unattended = e.Args.Length != 0;
            if (unattended)
            {
                // 自動検証で対話ダイアログを出さない。終了コードと標準エラーで失敗を返す。
                Console.Error.WriteLine(error.ToString());
            }
            else MessageBox.Show(UserError.Text(error), "BellTeam", MessageBoxButton.OK, MessageBoxImage.Error);
            Shutdown(1);
        }
    }
    // Mac preview image of the crop sheet: the left half blue, the right half green.
    private static BitmapSource SplitSwatch()
    {
        const int width = 400, height = 300; var pixels = new byte[width * height * 4];
        for (var y = 0; y < height; y++) for (var x = 0; x < width; x++) { var at = (y * width + x) * 4; var left = x < width / 2; pixels[at] = (byte)(left ? 0xFF : 0x59); pixels[at + 1] = (byte)(left ? 0x84 : 0xC2); pixels[at + 2] = (byte)(left ? 0x0A : 0x34); pixels[at + 3] = 255; }
        var bitmap = BitmapSource.Create(width, height, 96, 96, PixelFormats.Bgra32, null, pixels, width * 4); bitmap.Freeze(); return bitmap;
    }
    private static BitmapSource Swatch(byte red, byte green, byte blue)
    {
        var pixels = new byte[60 * 60 * 4]; for (var index = 0; index < pixels.Length; index += 4) { pixels[index] = blue; pixels[index + 1] = green; pixels[index + 2] = red; pixels[index + 3] = 255; }
        var bitmap = BitmapSource.Create(60, 60, 96, 96, PixelFormats.Bgra32, null, pixels, 60 * 4); bitmap.Freeze(); return bitmap;
    }
    private static System.Windows.Controls.Expander FindExpander(DependencyObject root)
    {
        var pending = new Stack<DependencyObject>(); pending.Push(root);
        while (pending.TryPop(out var current))
        {
            if (current is System.Windows.Controls.Expander expander) return expander;
            for (var index = 0; index < VisualTreeHelper.GetChildrenCount(current); index++) pending.Push(VisualTreeHelper.GetChild(current, index));
        }
        throw new InvalidOperationException(AppStrings.App_xaml_FindExpander_1);
    }
    private static void WritePng(Window window, int width, int height, string path)
    {
        var root = (FrameworkElement)window.Content;
        // Contentだけを描く画像にも、実際の窓の背景を含める。
        if (root is System.Windows.Controls.Panel { Background: null } panel) panel.Background = window.Background ?? SystemColors.WindowBrush;
        root.Measure(new Size(width, height)); root.Arrange(new Rect(0, 0, width, height)); root.UpdateLayout();
        var bitmap = new RenderTargetBitmap(width, height, 96, 96, PixelFormats.Pbgra32); bitmap.Render(root);
        var encoder = new PngBitmapEncoder(); encoder.Frames.Add(BitmapFrame.Create(bitmap));
        var output = Path.GetFullPath(path); Directory.CreateDirectory(Path.GetDirectoryName(output)!);
        using var stream = File.Create(output); encoder.Save(stream);
    }
    protected override void OnExit(ExitEventArgs e) { instance?.Dispose(); base.OnExit(e); }
}

// Render seam (16c): this PC's facts for the fixture screens. Nothing here is read from the real PC, and the host key is never read.
internal sealed class RenderPc(OpenSshState openSsh) : IThisPc
{
    public IReadOnlyList<PcInterface> Interfaces() => [new("vEthernet (WSL)", "172.24.0.1", false, false), new("Ethernet", "192.168.1.11", false, true), new("Loopback Pseudo-Interface 1", "127.0.0.1", false, false)];
    public string MachineName => "FOX";
    public string UserName => "kite_";
    public string UserDomain => "FOX";
    public Task<OpenSshState> OpenSshAsync(int port, CancellationToken token) => Task.FromResult(openSsh);
    public Task<string> ReadHostKeyAsync(CancellationToken token) => throw new InvalidOperationException("The render never reads the host key.");
}
