using Avalonia.Automation;
using System.Diagnostics;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Input.Platform;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux;

// The files the Mac app bundles for its server setup screen; the project embeds the same sources.
internal static class EmbeddedAsset
{
    public static Stream Open(string name) => typeof(EmbeddedAsset).Assembly.GetManifestResourceStream(name) ?? throw new InvalidOperationException(LinuxStrings.StartupViews_Open_1(name));
    public static string Text(string name) { using var reader = new StreamReader(Open(name), Encoding.UTF8); return reader.ReadToEnd(); }
    public static Uri ProductUrl(string key)
    {
        using var product = JsonDocument.Parse(Text("product.json"));
        return new Uri(product.RootElement.GetProperty(key).GetString() ?? throw new InvalidOperationException(LinuxStrings.StartupViews_ProductUrl_1(key)));
    }
    // The brand app icon (Assets/bellteam-icon.png), the one the window and launcher use.
    public static Bitmap Icon(int pixelWidth) { using var stream = Open("BellTeam.png"); return Bitmap.DecodeToWidth(stream, pixelWidth); }
}

// Mac catalyst controls and BellTheme pieces used by the full-window screens.
internal static class MacUi
{
    public static TextBlock Text(string text, double size, IBrush? color = null, FontWeight weight = FontWeight.Normal, Thickness? margin = null) => BellTheme.Text(text, size, color, weight, margin);
    private static Control Label(string text, string? icon, IBrush color)
    {
        var line = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, Spacing = 6 };
        if (icon is not null) line.Children.Add(Icons.Draw(icon, 14, color));
        line.Children.Add(new TextBlock { Text = text, FontSize = 13, FontWeight = FontWeight.Normal, Foreground = color, VerticalAlignment = VerticalAlignment.Center });
        return line;
    }
    private static Button Chrome(string text, string? icon, IBrush fill, IBrush foreground, Action click)
    {
        var button = new Button { Classes = { "plain" }, Background = fill, Foreground = foreground, Padding = new Thickness(14, 5), CornerRadius = new CornerRadius(6), HorizontalAlignment = HorizontalAlignment.Left, Content = Label(text, icon, foreground) };
        AutomationProperties.SetName(button, text); button.Click += (_, _) => click(); return button;
    }
    // borderedProminent
    public static Button Prominent(string text, Action click, string? icon = null) => Chrome(text, icon, BellTheme.ProminentFill, Brushes.White, click);
    // the default (bordered) Mac button
    public static Button Bordered(string text, Action click, string? icon = null) => Chrome(text, icon, BellTheme.ButtonFill, BellTheme.Ink, click);
    // A button that only adds the click and the disabled look to its content (the Mac Button { label } form).
    public static Button Bare(Control content, Action click, string name)
    {
        var button = new Button { Classes = { "plain" }, Background = Brushes.Transparent, Padding = default, HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch, Content = content };
        AutomationProperties.SetName(button, name); button.Click += (_, _) => click(); return button;
    }
    // A text link such as the Mac Link.
    public static Button Link(string text, Action click)
    {
        var button = Bare(new TextBlock { Text = text, FontSize = 13, Foreground = BellTheme.Violet }, click, text); button.HorizontalAlignment = HorizontalAlignment.Left; return button;
    }
    // bellCard(): white at 91 %, a 24 pt corner, a faint line and a soft shadow.
    public static Border Card(Control child, Thickness padding) => new()
    {
        Child = child, Padding = padding, CornerRadius = new CornerRadius(24), Background = new SolidColorBrush(Color.FromArgb(0xE8, 255, 255, 255)), BorderBrush = new SolidColorBrush(Color.FromArgb(0xA6, 0xE5, 0xE3, 0xF0)), BorderThickness = new Thickness(1),
        BoxShadow = BoxShadows.Parse("0 8 16 0 #09000000")
    };
    public static void OpenUrl(Uri address, Action<string> failed)
    {
        try { ExternalLink.Launch(address); }
        catch (Exception error) { failed(LinuxStrings.StartupViews_OpenUrl_1(error.Message)); }
    }
}

// Mac BellBackground: a violet-to-white diagonal wash and one soft violet disc.
internal class StartupBackdrop : Grid
{
    public StartupBackdrop()
    {
        ClipToBounds = true;
        Background = new LinearGradientBrush
        {
            StartPoint = new RelativePoint(0, 0, RelativeUnit.Relative), EndPoint = new RelativePoint(1, 1, RelativeUnit.Relative),
            GradientStops = [new GradientStop(Color.FromRgb(0xEC, 0xE6, 0xFE), 0), new GradientStop(Color.FromRgb(0xF8, 0xF8, 0xFB), .5), new GradientStop(Colors.White, 1)]
        };
        Children.Add(new Avalonia.Controls.Shapes.Ellipse { Width = 380, Height = 380, Fill = new SolidColorBrush(Color.FromArgb(20, 0x61, 0x47, 0xD4)), Effect = new BlurEffect { Radius = 65 }, RenderTransform = new TranslateTransform(170, -330), IsHitTestVisible = false });
    }
    protected static ScrollViewer Scroll(StackPanel column, double maxWidth, Thickness margin)
    {
        column.MaxWidth = maxWidth; column.Margin = margin; column.HorizontalAlignment = HorizontalAlignment.Center;
        return new ScrollViewer { VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled, Content = column };
    }
}

// Mac RootView .checking.
internal sealed class StartupOpeningView : StartupBackdrop
{
    public StartupOpeningView()
    {
        var stack = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        stack.Children.Add(new Spinner(BellTheme.Secondary, 20) { HorizontalAlignment = HorizontalAlignment.Center });
        stack.Children.Add(MacUi.Text(LinuxStrings.StartupViews_StartupOpeningView_1, 11, BellTheme.Secondary, margin: new Thickness(0, 8, 0, 0)));
        Children.Add(stack);
    }
}

// Mac RootView .failure(message): ContentUnavailableView with 「もう一度試す」. Windows adds 「接続先を変更」 because the saved address may be the problem.
internal sealed class StartupFailureView : StartupBackdrop
{
    public StartupFailureView(string? message, Action retry, Action changeServer)
    {
        var stack = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, MaxWidth = 460, Margin = new Thickness(30) };
        var icon = Icons.Draw(Icons.Warning, 46, BellTheme.Secondary, thickness: 1.5); icon.HorizontalAlignment = HorizontalAlignment.Center; icon.Margin = new Thickness(0, 0, 0, 10); stack.Children.Add(icon);
        var title = MacUi.Text(LinuxStrings.StartupViews_StartupFailureView_1, 17, BellTheme.Ink, FontWeight.Bold); title.TextAlignment = TextAlignment.Center; stack.Children.Add(title);
        if (!string.IsNullOrEmpty(message)) { var detail = MacUi.Text(message, 13, BellTheme.Secondary, margin: new Thickness(0, 6, 0, 0)); detail.TextAlignment = TextAlignment.Center; stack.Children.Add(detail); }
        var actions = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 18, 0, 0), Spacing = 10 };
        actions.Children.Add(MacUi.Prominent(LinuxStrings.StartupViews_StartupFailureView_2, retry)); actions.Children.Add(MacUi.Bordered(LinuxStrings.ConnectView_ConnectView_5, changeServer));
        stack.Children.Add(actions); Children.Add(stack);
    }
}

// a485 7e: the server's entitlement is "none", so the native app shows this instead of itself; the browser version is abolished. Linux and Android share it.
internal sealed class PaywallView : StartupBackdrop
{
    public PaywallView(Action recheck, Action changeServer)
    {
        var stack = new StackPanel { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, MaxWidth = 460, Margin = new Thickness(30) };
        var title = MacUi.Text(SubscriptionText.Paywall, 17, BellTheme.Ink, FontWeight.Bold); title.TextAlignment = TextAlignment.Center; title.TextWrapping = TextWrapping.Wrap; stack.Children.Add(title);
        var actions = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(0, 18, 0, 0), Spacing = 10 };
        actions.Children.Add(MacUi.Prominent(LinuxStrings.StartupViews_PaywallView_1, recheck)); actions.Children.Add(MacUi.Bordered(LinuxStrings.ConnectView_ConnectView_5, changeServer));
        stack.Children.Add(actions); Children.Add(stack);
    }
}

// Mac ServerSetupView.
internal sealed class ServerSetupView : StartupBackdrop
{
    internal const string DefaultLocalServerUrl = "http://localhost:18891";
    private readonly Action<string> connect;
    private readonly TextBox address = new() { Classes = { "bare" }, FontSize = 13, VerticalContentAlignment = VerticalAlignment.Center, PlaceholderText = LinuxStrings.StartupViews_address_1, PlaceholderForeground = BellTheme.Muted };
    private readonly TextBlock error = MacUi.Text("", 12, BellTheme.Red, margin: new Thickness(0, 22, 0, 0));
    private readonly Border localOfferCard;
    private readonly Button localConnectButton;
    private readonly CancellationTokenSource probeLife = new();
    public string Address { get => address.Text ?? ""; set => address.Text = value; }
    public string? ErrorText => error.IsVisible ? error.Text : null;
    internal bool LocalOfferVisible => localOfferCard.IsVisible;
    internal Button LocalConnectButton => localConnectButton;
    internal Task ProbeTask { get; }

    // connect validates and starts the connection; a thrown error is shown under the field (the Mac errorText).
    // probeLocal (optional for tests) defaults to a read-only GET http://localhost:18891/api/session (1.5s timeout) on Linux desktop, skipped on Android.
    public ServerSetupView(Action<string> connect, Action openGuide, string initial = "", Func<CancellationToken, Task<bool>>? probeLocal = null)
    {
        this.connect = connect; address.Text = initial; error.IsVisible = false;
        address.TextChanged += (_, _) => error.IsVisible = false;   // an edit makes the last refusal stale
        var column = new StackPanel();
        // The same brand tile, size and centre axis as the account screen that follows.
        var icon = Round.Clip(new Image { Source = EmbeddedAsset.Icon(176), Stretch = Stretch.UniformToFill, Width = 88, Height = 88 }, 22); icon.HorizontalAlignment = HorizontalAlignment.Center; column.Children.Add(icon);
        var title = MacUi.Text(LinuxStrings.OnboardingView_Render_1, 34, BellTheme.Ink, FontWeight.Bold, new Thickness(0, 18, 0, 0)); title.HorizontalAlignment = HorizontalAlignment.Center; title.TextAlignment = TextAlignment.Center; column.Children.Add(title);
        var intro = MacUi.Text(LinuxStrings.StartupViews_ServerSetupView_2, 13, BellTheme.Muted, margin: new Thickness(0, 14, 0, 0)); intro.HorizontalAlignment = HorizontalAlignment.Center; intro.TextAlignment = TextAlignment.Center; column.Children.Add(intro);

        var localBox = new StackPanel { Spacing = 10 };
        localBox.Children.Add(MacUi.Text(LinuxStrings.StartupViews_LocalServerDetected, 13, BellTheme.Ink, FontWeight.Bold));
        localBox.Children.Add(MacUi.Text(DefaultLocalServerUrl, 12, BellTheme.Muted));
        localConnectButton = MacUi.Prominent(LinuxStrings.StartupViews_LocalServerConnect, ConnectLocal);
        localConnectButton.Name = "server-local-connect";
        localBox.Children.Add(localConnectButton);
        localOfferCard = MacUi.Card(localBox, new Thickness(18));
        localOfferCard.Margin = new Thickness(0, 22, 0, 0);
        localOfferCard.IsVisible = false;
        column.Children.Add(localOfferCard);

        var guide = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto") };
        var box = Icons.Draw(Icons.Book, 22); box.Margin = new Thickness(0, 0, 16, 0); guide.Children.Add(box);
        var words = new StackPanel { VerticalAlignment = VerticalAlignment.Center }; words.Children.Add(MacUi.Text(LinuxStrings.StartupViews_ServerSetupView_3, 13, BellTheme.Ink, FontWeight.Bold)); words.Children.Add(MacUi.Text(LinuxStrings.StartupViews_ServerSetupView_4, 11, BellTheme.Ink, margin: new Thickness(0, 6, 0, 0)));
        Grid.SetColumn(words, 1); guide.Children.Add(words);
        var chevron = Icons.Draw(Icons.ChevronRight, 16); Grid.SetColumn(chevron, 2); guide.Children.Add(chevron);
        var guideButton = MacUi.Bare(MacUi.Card(guide, new Thickness(20)), openGuide, LinuxStrings.StartupViews_ServerSetupView_3); guideButton.Margin = new Thickness(0, 22, 0, 0);
        guideButton.Name = "server-installation-guide"; column.Children.Add(guideButton);
        column.Children.Add(MacUi.Text(LinuxStrings.StartupViews_ServerSetupView_6, 13, BellTheme.Ink, FontWeight.Bold, new Thickness(0, 30, 0, 0)));
        column.Children.Add(MacUi.Text(OperatingSystem.IsAndroid() ? LinuxStrings.StartupViews_ServerSetupView_Android : LinuxStrings.StartupViews_ServerSetupView_7, 13, BellTheme.Muted, margin: new Thickness(0, 22, 0, 0)));
        AutomationProperties.SetName(address, LinuxStrings.StartupViews_address_1); address.Name = "server-address"; Avalonia.Input.TextInput.TextInputOptions.SetContentType(address, Avalonia.Input.TextInput.TextInputContentType.Url); Avalonia.Input.TextInput.TextInputOptions.SetAutoCapitalization(address, false);
        address.KeyDown += (_, args) => { if (args.Key == Key.Enter) { args.Handled = true; Continue(); } };
        Control field = address;
        if (OperatingSystem.IsAndroid())
        {
            // A phone's long-press paste is hard to find: one tap while the field is empty.
            var chip = MacUi.Bordered(LinuxStrings.GuidedAuth_Paste, () => _ = PasteAddress()); chip.Name = "server-address-paste"; chip.Margin = new Thickness(8, 0, 0, 0); chip.VerticalAlignment = VerticalAlignment.Center;
            address.TextChanged += (_, _) => chip.IsVisible = string.IsNullOrEmpty(address.Text); chip.IsVisible = string.IsNullOrEmpty(address.Text);
            var line = new DockPanel(); DockPanel.SetDock(chip, Dock.Right); line.Children.Add(chip); line.Children.Add(address); field = line;
        }
        var card = MacUi.Card(field, new Thickness(18)); card.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(card);
        column.Children.Add(error);
        var go = new Grid { Height = 60 }; var arrow = Icons.Draw(Icons.ChevronRight, 18, Brushes.White); arrow.HorizontalAlignment = HorizontalAlignment.Right;
        var label = MacUi.Text(LinuxStrings.StartupViews_ServerSetupView_9, 17, Brushes.White, FontWeight.SemiBold); label.VerticalAlignment = VerticalAlignment.Center; go.Children.Add(label); go.Children.Add(arrow);
        var fill = new Border { Child = go, Background = BellTheme.ProminentFill, CornerRadius = new CornerRadius(20), Padding = new Thickness(23, 0) };
var next = MacUi.Bare(fill, Continue, LinuxStrings.StartupViews_ServerSetupView_9); next.Margin = new Thickness(0, 22, 0, 0);   // only the rounded pill, no grey plate around it
        column.Children.Add(next);
        Children.Add(Scroll(column, 460, new Thickness(30, 68, 30, 40)));

        DetachedFromVisualTree += (_, _) => probeLife.Cancel();
        var probe = probeLocal ?? (OperatingSystem.IsAndroid() ? static _ => Task.FromResult(false) : ProbeDefaultLocalAsync);
        ProbeTask = RunLocalProbeAsync(probe);
    }

    private async Task PasteAddress()
    {
        try { if (TopLevel.GetTopLevel(this)?.Clipboard is { } clipboard && await clipboard.TryGetTextAsync() is { } text) address.Text = text.Trim(); }
        catch (Exception failure) { error.Text = failure.Message; error.IsVisible = true; }
    }

    internal void ConnectLocal()
    {
        Address = DefaultLocalServerUrl;
        Continue();
    }

    public void Continue()
    {
        error.IsVisible = false;
        try { connect(Address); }
        catch (Exception failure) { error.Text = failure.Message; error.IsVisible = true; }
    }

    private async Task RunLocalProbeAsync(Func<CancellationToken, Task<bool>> probe)
    {
        try
        {
            var found = await probe(probeLife.Token);
            if (!found || probeLife.IsCancellationRequested) return;
            if (Dispatcher.UIThread.CheckAccess()) localOfferCard.IsVisible = true;
            else await Dispatcher.UIThread.InvokeAsync(() => { if (!probeLife.IsCancellationRequested) localOfferCard.IsVisible = true; });
        }
        catch (OperationCanceledException) { }
        catch (Exception) { }
    }

    private static async Task<bool> ProbeDefaultLocalAsync(CancellationToken token)
    {
        using var client = new HttpClient { Timeout = TimeSpan.FromMilliseconds(1500) };
        using var response = await client.GetAsync(DefaultLocalServerUrl + "/api/session", HttpCompletionOption.ResponseHeadersRead, token);
        return (int)response.StatusCode is >= 200 and < 500;
    }
}

// Mac ServerInstallationGuide, shown in the shared sheet titled 「サーバーの導入ガイド」.
// Windows has no share sheet: the Mac "share" buttons become "open the repository in the browser" and "copy the guide URL".
internal sealed class ServerGuideView : ScrollViewer
{
    protected override Type StyleKeyOverride => typeof(ScrollViewer);   // without it a subclass gets no scrolling template
    public static string AiRequest => LinuxStrings.StartupViews_AiRequest_1(EmbeddedAsset.ProductUrl("repositoryUrl").AbsoluteUri);
    private readonly Func<string, Task> copy;
    private readonly Action<Uri> open;
    private readonly TextBlock failure = MacUi.Text("", 12, BellTheme.Red, margin: new Thickness(0, 8, 0, 0));
    private readonly TextBlock copyRequestLabel = new() { Text = LinuxStrings.StartupViews_copyRequestLabel_1, FontSize = 13, Foreground = Brushes.White };
    private readonly TextBlock copyGuideLabel = new() { Text = LinuxStrings.StartupViews_copyGuideLabel_1, FontSize = 13, Foreground = BellTheme.Ink };
    public string CopyRequestLabel => copyRequestLabel.Text ?? "";
    public ServerGuideView(Func<string, Task>? copy = null, Action<Uri>? open = null)
    {
        this.copy = copy ?? new Func<string, Task>(text => TopLevel.GetTopLevel(this)?.Clipboard?.SetTextAsync(text) ?? throw new InvalidOperationException(LinuxStrings.ImageViewer_CopyAsync_1));
        this.open = open ?? (address => MacUi.OpenUrl(address, Fail));
        failure.IsVisible = false;
        VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto; HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled;
        var column = new StackPanel { MaxWidth = 720, Margin = new Thickness(24), HorizontalAlignment = HorizontalAlignment.Center };
        var banner = MacUi.Text(LinuxStrings.StartupViews_GuidePrerequisite, 13, BellTheme.Muted); banner.TextWrapping = TextWrapping.Wrap; column.Children.Add(banner);
        // Path A: hand the setup to an AI on the PC.
        var path = new StackPanel { Spacing = 12 };
        var head = new DockPanel();
        var tile = new Border { Width = 40, Height = 40, CornerRadius = new CornerRadius(12), Background = BellTheme.ProminentFill, Child = Icons.Draw(Icons.Sparkle, 20, Brushes.White), Margin = new Thickness(0, 0, 12, 0), VerticalAlignment = VerticalAlignment.Top };
        DockPanel.SetDock(tile, Dock.Left); head.Children.Add(tile);
        var title = MacUi.Text(LinuxStrings.StartupViews_ServerGuideView_2, 15, BellTheme.Ink, FontWeight.Bold); title.TextWrapping = TextWrapping.Wrap; title.VerticalAlignment = VerticalAlignment.Center; head.Children.Add(title); path.Children.Add(head);
        var about = MacUi.Text(LinuxStrings.StartupViews_GuidePathAbout, 13, BellTheme.Muted); about.TextWrapping = TextWrapping.Wrap; path.Children.Add(about);
        var copyRequest = MacUi.Prominent("", () => _ = Copy(AiRequest, copyRequestLabel, LinuxStrings.StartupViews_copyRequestLabel_1)); copyRequest.Content = copyRequestLabel;
        copyRequest.Name = "server-ai-request-copy"; path.Children.Add(copyRequest);
        path.Children.Add(MacUi.Bordered(LinuxStrings.StartupViews_ServerGuideView_4, () => this.open(EmbeddedAsset.ProductUrl("repositoryUrl"))));
        var pathCard = MacUi.Card(path, new Thickness(18)); pathCard.Margin = new Thickness(0, 16, 0, 0); column.Children.Add(pathCard);
        column.Children.Add(failure);
        var body = new MarkdownView { FontSize = 18, Margin = new Thickness(0, 22, 0, 0) }; body.Source = ManualSteps(EmbeddedAsset.Text(AppLanguage.ServerGuideDocument));
        body.Name = "server-installation-content"; column.Children.Add(body);
        var pc = MacUi.Prominent(LinuxStrings.StartupViews_ServerGuideView_5, () => this.open(EmbeddedAsset.ProductUrl(AppLanguage.ServerGuideUrlKey))); pc.Margin = new Thickness(0, 22, 0, 0); column.Children.Add(pc);
        var copyGuide = MacUi.Bordered("", () => _ = Copy(EmbeddedAsset.ProductUrl(AppLanguage.ServerGuideUrlKey).AbsoluteUri, copyGuideLabel, LinuxStrings.StartupViews_copyGuideLabel_1)); copyGuide.Content = copyGuideLabel; copyGuide.Margin = new Thickness(0, 12, 0, 0); column.Children.Add(copyGuide);
        Content = column;
    }
    // The document's first part repeats the card above; the app shows what follows the marker.
    internal static string ManualSteps(string document)
    {
        const string marker = "<!-- MANUAL_SETUP_START -->";
        var at = document.IndexOf(marker, StringComparison.Ordinal);
        return at < 0 ? throw new InvalidOperationException("server installation guide has no " + marker) : document[(at + marker.Length)..].TrimStart();
    }
    private void Fail(string message) { failure.Text = message; failure.IsVisible = true; }
    // Mac: the label becomes 「コピーしました」 after the copy. A clipboard that cannot be written is shown, not hidden.
    private async Task Copy(string text, TextBlock label, string original)
    {
        try { await copy(text); failure.IsVisible = false; }
        catch (Exception error) { Fail(LinuxStrings.StartupViews_Copy_1(error.Message)); return; }
        label.Text = LinuxStrings.ApprovalsDetail_Answered_6;
    }
}

// Mac LoginView. The button runs the Cloudflare Access browser sign-in (CloudflareTransfer); signIn returns the failure sentence, or null when the session is connected again.
internal sealed class LoginView : StartupBackdrop
{
    public LoginView(Action changeServer, Func<Task<string?>> signIn)
    {
        var frame = new Grid { MaxWidth = 520, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(30, 40), RowDefinitions = new RowDefinitions("*,Auto") };
        var middle = new StackPanel { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center };
        var glow = new Grid { Width = 290, Height = 290, Margin = new Thickness(0, 0, 0, 42) };
        glow.Children.Add(new Avalonia.Controls.Shapes.Ellipse { Width = 290, Height = 290, Fill = new SolidColorBrush(Color.FromArgb(41, 0x61, 0x47, 0xD4)), Effect = new BlurEffect { Radius = 45 } });
        var portrait = Round.Clip(new Image { Source = EmbeddedAsset.Icon(352), Stretch = Stretch.UniformToFill, Width = 176, Height = 176 }, 48);
        glow.Children.Add(new Border { Width = 182, Height = 182, CornerRadius = new CornerRadius(51), BorderBrush = Brushes.White, BorderThickness = new Thickness(3), Child = portrait, BoxShadow = BoxShadows.Parse("0 17 30 0 #386147D4") });
        middle.Children.Add(glow);
        var title = MacUi.Text("BellTeam", 48, BellTheme.Ink, FontWeight.Bold); title.TextAlignment = TextAlignment.Center; middle.Children.Add(title);
        var tagline = MacUi.Text(LinuxStrings.StartupViews_LoginView_1, 17, BellTheme.Muted, FontWeight.Medium, new Thickness(0, 12, 0, 0)); tagline.TextAlignment = TextAlignment.Center; middle.Children.Add(tagline);
        frame.Children.Add(middle);
        var bottom = new StackPanel(); Grid.SetRow(bottom, 1);
        var row = new Grid { Height = 60 };
        var lockIcon = Icons.Draw(Icons.Lock, 22, Brushes.White); lockIcon.HorizontalAlignment = HorizontalAlignment.Left;
        var text = MacUi.Text(LinuxStrings.StartupViews_LoginView_2, 17, Brushes.White, FontWeight.SemiBold); text.Margin = new Thickness(32, 0, 0, 0); text.VerticalAlignment = VerticalAlignment.Center;
        var arrow = Icons.Draw(Icons.ChevronRight, 18, Brushes.White); arrow.HorizontalAlignment = HorizontalAlignment.Right; row.Children.Add(lockIcon); row.Children.Add(text); row.Children.Add(arrow);
        var fill = new Border { Child = row, Background = BellTheme.ProminentFill, CornerRadius = new CornerRadius(20), Padding = new Thickness(23, 0) };
        var notice = MacUi.Text("", 12, BellTheme.Red, margin: new Thickness(0, 8, 0, 0)); notice.TextAlignment = TextAlignment.Center;
        Button? login = null;
        login = MacUi.Bare(fill, () => _ = Run(), LinuxStrings.StartupViews_LoginView_2);
        // The shadow is outside the button: inside, the button's bounds cut it into pale square corners.
        bottom.Children.Add(new Border { Child = login, CornerRadius = new CornerRadius(20), BoxShadow = BoxShadows.Parse("0 8 16 0 #386147D4") });
        async Task Run() { login!.IsEnabled = false; notice.Text = ""; if (await signIn() is { } failure) notice.Text = failure; login.IsEnabled = true; }
        var caption = MacUi.Text(LinuxStrings.StartupViews_LoginView_4, 12, BellTheme.Muted, margin: new Thickness(0, 18, 0, 0)); caption.TextAlignment = TextAlignment.Center; bottom.Children.Add(caption);
        bottom.Children.Add(notice);
        var change = MacUi.Bordered(LinuxStrings.ConnectView_ConnectView_5, changeServer); change.HorizontalAlignment = HorizontalAlignment.Center; change.Margin = new Thickness(0, 14, 0, 0); bottom.Children.Add(change);
        frame.Children.Add(bottom); Children.Add(frame);
    }
}
