using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using BellTeam.Core;
using Microsoft.Win32;

namespace BellTeam.App;

// The in-window sheet a sheet host (MainWindow) shows over the conversation; the inspector and the image actions open their sheets through it.
public interface IInspectorHost
{
    void OpenSheet(string title, UIElement content);
    void CloseSheet();
    Window? OwnerWindow { get; }
    // Mac: the member editor is a window of its own, the room editor a sheet.
    void EditMember(string id);
    void EditRoom(string id);
    // 「AIと操作」's chart buttons: the 工程表 window on that chart.
    void OpenLatticeChart(string projectId);
    // The crop sheet over whatever is open; null when it is cancelled or the sheet it belongs to goes away.
    Task<AvatarCropOutcome?> CropAsync(BitmapSource image, AvatarVariant variant, AvatarCropRect? initialCrop, bool wantsSelection);
}

// Mac BotProfileAvatarActions: the 小画像 / 大画像 sheet. 画像変更 picks a file and crops it, 画像調整 re-crops the current (or kept) image;
// the save itself runs in AvatarImageSession and reports in the inspector.
public sealed class AvatarActionsView : Grid, IDisposable
{
    private readonly Workspace workspace;
    private readonly Bot bot;
    private readonly ConversationEntry entry;
    private readonly AvatarVariant variant;
    private readonly AvatarImageSession session;
    private readonly IInspectorHost host;
    private readonly CancellationTokenSource lifetime;
    private AvatarProfile? settings;
    // stale-read.machine.json
    private readonly StaleRead unsupportedRead = new();
    private bool unsupported { get => unsupportedRead.Stale; set => unsupportedRead.Stale = value; }
    // one-send.machine.json
    private readonly OneSend loadingFlight = new();
    private bool loading { get => loadingFlight.Sending; set => loadingFlight.Sending = value; }
    private string? errorText;
    private BitmapSource? previewImage;
    // stale-read.machine.json
    private readonly StaleRead previewFailedRead = new();
    private bool previewFailed { get => previewFailedRead.Stale; set => previewFailedRead.Stale = value; }
    private string? previewKey;
    public event Action? BusyChanged;
    public bool Busy => session.Saving;
    // The first preview (current image or kept selection) has been looked up.
    public Task Ready { get; private set; } = Task.CompletedTask;
    public AvatarActionsView(Workspace workspace, ConversationEntry entry, AvatarVariant variant, AvatarImageSession session, IInspectorHost host)
    {
        this.workspace = workspace; this.entry = entry; bot = entry.Bot ?? throw new ArgumentException(AppStrings.AvatarActions_AvatarActionsView_1); this.variant = variant; this.session = session; this.host = host;
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(workspace.ConnectionToken);
        Background = (Brush)Application.Current.FindResource("ConversationBackground");
        session.Changed += Changed; Rebuild();
    }
    public void Dispose() { session.Changed -= Changed; lifetime.Cancel(); lifetime.Dispose(); }
    private void Changed() { BusyChanged?.Invoke(); Rebuild(); }

    private static readonly Brush Muted = SecretCard.Frozen(Color.FromRgb(0x5F, 0x64, 0x79));
    private static readonly Brush Red = SecretCard.Frozen(Color.FromRgb(0xB9, 0x1C, 0x1C));
    private AvatarSelection? Pending => session.Pending(variant);

    private void Rebuild()
    {
        var column = new StackPanel { Width = 340, Margin = new Thickness(24), VerticalAlignment = VerticalAlignment.Top, HorizontalAlignment = HorizontalAlignment.Center, IsEnabled = !session.Saving };
        void Add(UIElement element) { if (column.Children.Count != 0 && element is FrameworkElement item) item.Margin = new Thickness(0, 20, 0, 0); column.Children.Add(element); }
        Add(PreviewBox());
        var pending = Pending;
        var change = InspectorUi.Prominent(AppStrings.AvatarActions_Rebuild_1); change.IsEnabled = !(loading || unsupported || pending is not null); change.Click += async (_, _) => await ChangeAsync();
        System.Windows.Automation.AutomationProperties.SetAutomationId(change, "profile-image-change"); Add(change);
        var adjust = InspectorUi.Bordered(AppStrings.AvatarActions_Rebuild_2, wide: true); adjust.IsEnabled = !(loading || unsupported); adjust.Click += async (_, _) => await AdjustAsync();
        System.Windows.Automation.AutomationProperties.SetAutomationId(adjust, "profile-image-adjust"); Add(adjust);
        var hasImage = variant == AvatarVariant.Small ? bot.AvatarVersion.Length != 0 : !bot.UsesSmallImage;
        var clear = InspectorUi.Bordered(variant == AvatarVariant.Small ? AppStrings.AvatarActions_Rebuild_7 : AppStrings.AvatarActions_Rebuild_8, wide: true, destructive: true); clear.IsEnabled = pending is null && hasImage;
        clear.Click += (_, _) => { host.CloseSheet(); _ = session.ClearAsync(workspace.Management, bot.Id, variant, version => workspace.AvatarVersion(bot.Id, version), workspace.RefreshForImageAsync, workspace.ConnectionToken); };
        System.Windows.Automation.AutomationProperties.SetAutomationId(clear, "profile-image-clear"); Add(clear);
        if (loading) Add(InspectorUi.Progress(AppStrings.AvatarActions_Rebuild_3));
        if (session.Error(variant) is { } status) Add(InspectorUi.Note(status, Red));
        if (pending is not null)
        {
            Add(InspectorUi.Note(BotProfileText.PendingKept, Muted));
            var confirm = InspectorUi.Bordered(AppStrings.AvatarActions_Rebuild_4, wide: true); confirm.Click += async (_, _) => { if (await session.ConfirmAsync(workspace.Management, bot.Id, variant, version => workspace.AvatarVersion(bot.Id, version), workspace.RefreshForImageAsync, workspace.ConnectionToken)) host.CloseSheet(); }; Add(confirm);
            var discard = InspectorUi.Bordered(AppStrings.AvatarActions_Rebuild_5, wide: true, destructive: true); discard.Click += (_, _) => session.Discard(variant); Add(discard);
            Add(InspectorUi.Note(BotProfileText.ChangeBlocked, Muted));
        }
        if (settings is not null && pending is null && settings.AdjustmentImage(variant).Source.Length == 0) Add(InspectorUi.Note(BotProfileText.NoSourceNote, Muted));
        if (settings is null && errorText is not null) { var reload = InspectorUi.Bordered(AppStrings.AvatarActions_Rebuild_6, wide: true); reload.Click += async (_, _) => await LoadSettingsAsync(); Add(reload); }
        if (errorText is not null) Add(InspectorUi.Note(errorText, Red));
        Children.Clear(); Children.Add(new ScrollViewer { VerticalScrollBarVisibility = ScrollBarVisibility.Auto, Content = column });
        var key = pending?.Render ?? "current";
        if (key != previewKey) { previewKey = key; previewImage = null; previewFailed = false; Ready = LoadPreviewAsync(key, pending); }
    }

    private UIElement PreviewBox()
    {
        const double side = 220;
        var radius = variant == AvatarVariant.Small ? side * .31 : 20;
        var accent = MemberAccent.Of(bot.Id, bot.Color);
        var box = new Border { Width = side, Height = side, CornerRadius = new CornerRadius(radius), HorizontalAlignment = HorizontalAlignment.Center, Background = new LinearGradientBrush(Color.FromArgb(190, accent.R, accent.G, accent.B), accent, 45) };
        if (previewImage is not null) box.Background = new ImageBrush(previewImage) { Stretch = Stretch.UniformToFill };
        else if (previewFailed) box.Child = new TextBlock { Text = System.Globalization.StringInfo.GetNextTextElement(bot.Name.Length == 0 ? "B" : bot.Name), FontSize = 72, FontWeight = FontWeights.Bold, Foreground = Brushes.White, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        System.Windows.Automation.AutomationProperties.SetName(box, previewImage is null ? AppStrings.AvatarActions_PreviewBox_1 : variant == AvatarVariant.Small ? AppStrings.AvatarActions_PreviewBox_2 : AppStrings.AvatarActions_PreviewBox_3);
        System.Windows.Automation.AutomationProperties.SetAutomationId(box, "profile-image-preview-" + (variant == AvatarVariant.Small ? "small" : "large"));
        return box;
    }

    private async Task LoadPreviewAsync(string key, AvatarSelection? pending)
    {
        try
        {
            BitmapSource? image = null;
            if (pending is not null) image = await DecodeAsync(pending.Render);
            else
            {
                var url = variant == AvatarVariant.Large && !bot.UsesSmallImage ? entry.LargeAvatarUrl : entry.AvatarUrl;
                if (url is not null) image = await workspace.AvatarAsync(url);
            }
            if (previewKey != key || lifetime.IsCancellationRequested) return;
            previewImage = image; Rebuild();
        }
        catch (Exception) { if (previewKey == key) { previewFailed = true; Rebuild(); } }
    }

    private static async Task<BitmapSource> DecodeAsync(string dataUrl)
    {
        var comma = dataUrl.IndexOf(',');
        if (comma < 0 || !dataUrl.StartsWith("data:image/", StringComparison.Ordinal)) throw new InvalidDataException(AppStrings.AvatarActions_DecodeAsync_1);
        return await ImageCodec.DecodeAsync(Convert.FromBase64String(dataUrl[(comma + 1)..]));
    }

    // Mac loadSettings: read the stored image fields once; an older server without them cannot edit the two images apart.
    public async Task<bool> LoadSettingsAsync()
    {
        if (session.Saving || lifetime.IsCancellationRequested) return false;
        if (settings is not null) return true;
        if (loading) return false;
        loading = true; Rebuild();
        try
        {
            var profile = await workspace.Management.GetAvatarProfileAsync(bot.Id, lifetime.Token);
            if (session.Saving || lifetime.IsCancellationRequested) return false;
            if (!profile.SupportsIndependentImages) { errorText = BotProfileText.UnsupportedServer; unsupported = true; return false; }
            settings = profile; unsupported = false; errorText = null; return true;
        }
        catch (OperationCanceledException) when (lifetime.IsCancellationRequested) { return false; }
        catch (BellApiException error) when (error.RequiresLogin) { return false; }
        catch (Exception error) { if (!session.Saving && !lifetime.IsCancellationRequested) errorText = AppStrings.AvatarActions_LoadSettingsAsync_1(UserError.Text(error)); return false; }
        finally { loading = false; if (!lifetime.IsCancellationRequested) Rebuild(); }
    }

    private async Task ChangeAsync()
    {
        if (!await LoadSettingsAsync()) return;
        var dialog = new OpenFileDialog { Filter = AppStrings.AvatarActions_ChangeAsync_1, Title = AppStrings.AvatarActions_ChangeAsync_2(variant.Label()) };
        if (dialog.ShowDialog(host.OwnerWindow) != true) return;
        try { await CropAsync((await ImageCodec.ReadAsync(dialog.FileName)).Preview, null); }
        catch (Exception) { errorText = AppStrings.AvatarActions_ChangeAsync_3; Rebuild(); }
    }

    private async Task AdjustAsync()
    {
        if (!await LoadSettingsAsync() || settings is null) return;
        string data; AvatarCropRect? initial;
        if (Pending is { } kept) { data = kept.Source; initial = kept.Crop; }
        else { var current = settings.AdjustmentImage(variant); data = current.Source.Length == 0 ? current.Render : current.Source; initial = current.Source.Length == 0 ? null : current.Crop; }
        try { await CropAsync(await DecodeAsync(data), initial); }
        catch (Exception) { errorText = Pending is not null ? AppStrings.AvatarActions_AdjustAsync_1 : AppStrings.AvatarActions_ChangeAsync_3; Rebuild(); }
    }

    // The crop sheet opens over this one; "使用する" closes this sheet and the save reports in the inspector, as on the Mac.
    private async Task CropAsync(BitmapSource image, AvatarCropRect? initial)
    {
        var outcome = await host.CropAsync(image, variant, initial, wantsSelection: true);
        if (outcome?.Selection is not { } selection || lifetime.IsCancellationRequested) return;
        host.CloseSheet();
        _ = session.SaveAsync(workspace.Management, bot.Id, variant, selection, version => workspace.AvatarVersion(bot.Id, version), workspace.RefreshForImageAsync, workspace.ConnectionToken);
    }
}
