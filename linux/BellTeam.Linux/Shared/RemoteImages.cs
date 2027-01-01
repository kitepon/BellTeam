using Avalonia.Automation;
using Avalonia;
using Avalonia.VisualTree;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Media.Imaging;

namespace BellTeam.Linux;

// Mac MessageImages: one image up to 230 wide, or a fanned stack of up to three 230x322 cards captioned "画像N枚".
public sealed class RemoteImages(LinuxWorkspace workspace) : StackPanel
{
    private const double CardWidth = 230;
    private const double CardHeight = CardWidth * 1.4;
    private string[] paths = [];
    private bool outgoing;
    public void Update(string[] urls, bool outgoing)
    {
        if (paths.SequenceEqual(urls) && this.outgoing == outgoing) return;
        paths = urls; this.outgoing = outgoing; Children.Clear();
        HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left;
        if (urls.Length == 0) return;
        var button = new Button { Classes = { "plain" }, Background = Brushes.Transparent, Padding = default, Margin = default, HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left };
        AutomationProperties.SetName(button, urls.Length > 1 ? LinuxStrings.RemoteImages_Update_1(urls.Length) : LinuxStrings.RemoteImages_Update_2);
        button.Click += (_, _) => this.FindAncestorOfType<IMessageHost>()?.ShowGallery(paths, 0);
        if (urls.Length == 1) { button.Content = Round.Clip(new RemoteImage(workspace, urls[0], decodeWidth: (int)CardWidth * 2) { Width = CardWidth }, 13); Children.Add(button); return; }
        // Mac: padding on the side the fan leans away from, 8 above and 22% of the card width below, so the fan stays inside its frame.
        var canvas = new Canvas { Width = CardWidth * 1.2, Height = 8 + CardHeight + CardWidth * .22 };
        var sign = outgoing ? -1 : 1; var origin = outgoing ? CardWidth * .2 : 0;
        for (var depth = Math.Min(urls.Length, 3) - 1; depth >= 0; depth--)
        {
            var inner = new Grid { Children = { new RemoteImage(workspace, urls[depth], cover: true, decodeWidth: (int)CardWidth * 2) } };
            if (depth > 0) inner.Children.Add(new Border { Background = new SolidColorBrush(Color.FromArgb(71, 255, 255, 255)) });
            var card = new Border
            {
                Width = CardWidth, Height = CardHeight, CornerRadius = new CornerRadius(18), BorderBrush = new SolidColorBrush(Color.FromArgb(20, 0, 0, 0)), BorderThickness = new Thickness(1), Background = Brushes.White,
                BoxShadow = BoxShadows.Parse("0 8 20 0 #2E000000"), Child = Round.Clip(inner, 17), RenderTransformOrigin = RelativePoint.Center
            };
            var scale = 1 - depth * .04;
            card.RenderTransform = new TransformGroup { Children = { new ScaleTransform(scale, scale), new RotateTransform(depth * 4 * sign), new TranslateTransform(depth * CardWidth * .10 * sign, depth * CardWidth * .11) } };
            Canvas.SetLeft(card, origin); Canvas.SetTop(card, 8); canvas.Children.Add(card);
        }
        var caption = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, Margin = new Thickness(0, 10, 0, 0), HorizontalAlignment = outgoing ? HorizontalAlignment.Right : HorizontalAlignment.Left };
        caption.Children.Add(Icons.Draw(Icons.Image, 14, BellTheme.Muted, thickness: 1.6));
        caption.Children.Add(new TextBlock { Text = LinuxStrings.ForwardViews_Share_2(urls.Length), FontSize = 13, Foreground = BellTheme.Muted });
        button.Content = canvas; Children.Add(button); Children.Add(caption);
    }
}

public sealed class RemoteImage : Grid
{
    private CancellationTokenSource? lifetime;
    private readonly LinuxWorkspace workspace;
    private readonly string path;
    private readonly int decodeWidth;
    private readonly Image image;
    private readonly TextBlock status = new() { Text = LinuxStrings.RemoteImages_status_1, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
    public Task LoadTask { get; private set; } = Task.CompletedTask;
    // The original bytes and their decoded picture once loaded (the viewer saves, opens and copies from them).
    public byte[]? Bytes { get; private set; }
    public Bitmap? Bitmap { get; private set; }
    public string Path => path;
    public RemoteImage(LinuxWorkspace workspace, string path, bool cover = false, int decodeWidth = 0)
    {
        this.workspace = workspace; this.path = path; this.decodeWidth = decodeWidth;
        image = new Image { Stretch = cover ? Stretch.UniformToFill : Stretch.Uniform };
        if (cover) { ClipToBounds = true; status.Text = LinuxStrings.RemoteImages_RemoteImage_1; status.FontSize = 12; }
        else MinHeight = 90; // Mac AuthenticatedImage placeholder (120x90) while loading
        Children.Add(image); Children.Add(status);
    }
    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e)
    {
        base.OnAttachedToVisualTree(e);
        if (lifetime is not null) return;
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(workspace.ViewToken);
        LoadTask = LoadAsync(lifetime.Token);
    }
    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e) { lifetime?.Cancel(); lifetime?.Dispose(); lifetime = null; base.OnDetachedFromVisualTree(e); }
    private async Task LoadAsync(CancellationToken token)
    {
        try
        {
            // F5: card pictures share Workspace's decoded cache, so re-opening a conversation reads nothing again; the viewer keeps the original bytes.
            byte[]? bytes = null;
            var bitmap = decodeWidth > 0 ? await workspace.ThumbnailAsync(path, decodeWidth, data => AvaloniaImageCodec.Instance.DecodeToWidthAsync(data, decodeWidth), token)
                : await AvaloniaImageCodec.Instance.DecodeAsync(bytes = await workspace.ImageAsync(path, token));
            token.ThrowIfCancellationRequested(); Bytes = bytes; Bitmap = bitmap; image.Source = bitmap; status.IsVisible = false; MinHeight = 0;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { if (!token.IsCancellationRequested) { status.Text = LinuxStrings.RemoteImages_LoadAsync_1; status.Foreground = Brushes.Firebrick; ToolTip.SetTip(this, error.Message); } }
    }
}

// Mac MessageImageGallery as a full-window dark cover inside the main window: × and "n / N" on top, the picture, then ‹ ›.
// Top right: ダウンロード (file dialog), ほかのアプリで開く, コピー. The picture zooms with the wheel or a pinch and pans by dragging.
// shortcut: no thumbnail strip, upgrade with the Windows ImageGallery strip when many-image messages need it.
public sealed class ImageGallery : Grid
{
    private readonly string[] paths;
    private readonly LinuxWorkspace workspace;
    private readonly Action close;
    private readonly ContentControl content = new();
    private readonly TextBlock position = new() { VerticalAlignment = VerticalAlignment.Center, HorizontalAlignment = HorizontalAlignment.Center, FontSize = 18, Foreground = Brushes.White };
    private readonly TextBlock notice = new() { HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(16, 0, 16, 20), Padding = new Thickness(14, 8), FontSize = 14, Foreground = Brushes.White, IsVisible = false, TextWrapping = TextWrapping.Wrap };
    private readonly Border noticeBack;
    public int Selected { get; private set; }
    public ZoomPane? Pane => content.Content as ZoomPane;
    public string Notice => notice.Text ?? "";
    public ImageGallery(LinuxWorkspace workspace, string[] paths, int initial, Action close)
    {
        this.workspace = workspace; this.paths = paths; this.close = close; Background = Brushes.Black;
        RowDefinitions = new RowDefinitions("Auto,*");
        var header = new Grid { Margin = new Thickness(16, 16, 16, 0), ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto") };
        header.Children.Add(Control(Icons.Close, LinuxStrings.ApprovalsViews_NotUsable_1, LinuxStrings.RemoteImages_ImageGallery_2, close));
        SetColumn(position, 1); header.Children.Add(position);
        var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        actions.Children.Add(Control(Icons.Download, LinuxStrings.RemoteImages_ImageGallery_3, LinuxStrings.RemoteImages_ImageGallery_4, () => _ = RunAsync(SaveAsync)));
        actions.Children.Add(Control(Icons.Export, LinuxStrings.RemoteImages_ImageGallery_5, LinuxStrings.RemoteImages_ImageGallery_6, () => _ = RunAsync(OpenWithAsync)));
        actions.Children.Add(Control(Icons.Copy, LinuxStrings.RemoteImages_ImageGallery_7, LinuxStrings.RemoteImages_ImageGallery_8, () => _ = RunAsync(CopyAsync)));
        SetColumn(actions, 2); header.Children.Add(actions); Children.Add(header);
        SetRow(content, 1); content.Margin = new Thickness(16); content.HorizontalContentAlignment = HorizontalAlignment.Stretch; content.VerticalContentAlignment = VerticalAlignment.Stretch; Children.Add(content);
        noticeBack = new Border { Child = notice, Background = new SolidColorBrush(Color.Parse("#CC202020")), CornerRadius = new CornerRadius(12), IsVisible = false, MaxWidth = 720, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Bottom, Margin = new Thickness(16, 0, 16, 24) };
        notice.Margin = default; notice.VerticalAlignment = VerticalAlignment.Center; notice.HorizontalAlignment = HorizontalAlignment.Center; notice.IsVisible = true;
        SetRow(noticeBack, 1); Children.Add(noticeBack);
        if (paths.Length > 1)
        {
            var previous = Control(Icons.ChevronRight, LinuxStrings.RemoteImages_ImageGallery_9, LinuxStrings.RemoteImages_ImageGallery_10, () => Move(-1)); previous.RenderTransform = new ScaleTransform(-1, 1); previous.RenderTransformOrigin = RelativePoint.Center;
            previous.HorizontalAlignment = HorizontalAlignment.Left; previous.VerticalAlignment = VerticalAlignment.Center; previous.Margin = new Thickness(16, 0, 0, 0); SetRow(previous, 1); Children.Add(previous);
            var next = Control(Icons.ChevronRight, LinuxStrings.RemoteImages_ImageGallery_11, LinuxStrings.RemoteImages_ImageGallery_12, () => Move(1));
            next.HorizontalAlignment = HorizontalAlignment.Right; next.VerticalAlignment = VerticalAlignment.Center; next.Margin = new Thickness(0, 0, 16, 0); SetRow(next, 1); Children.Add(next);
        }
        Show(initial);
    }
    private static Button Control(string icon, string name, string tip, Action click)
    {
        var button = new Button { Classes = { "plain" }, Width = 44, Height = 44, Padding = default, CornerRadius = new CornerRadius(22), Background = new SolidColorBrush(Color.Parse("#2EFFFFFF")), Content = Icons.Draw(icon, 20, Brushes.White), HorizontalContentAlignment = HorizontalAlignment.Center, VerticalContentAlignment = VerticalAlignment.Center };
        ToolTip.SetTip(button, tip); AutomationProperties.SetName(button, name); button.Click += (_, _) => click(); return button;
    }
    // Mac: ← and → wrap around the pictures, Esc closes.
    public void Move(int change) => Show((Selected + paths.Length + change) % paths.Length);
    public bool HandleKey(Key key, KeyModifiers modifiers = KeyModifiers.None)
    {
        if (modifiers == KeyModifiers.Control)
        {
            switch (key) { case Key.S: _ = RunAsync(SaveAsync); return true; case Key.O: _ = RunAsync(OpenWithAsync); return true; case Key.C: _ = RunAsync(CopyAsync); return true; }
            return false;
        }
        if (modifiers != KeyModifiers.None && modifiers != KeyModifiers.Shift) return false;
        if (key == Key.Escape) { close(); return true; }
        if (paths.Length > 1 && key is Key.Left or Key.Right) { Move(key == Key.Left ? -1 : 1); return true; }
        if (key is Key.OemPlus or Key.Add) { Pane?.ZoomBy(1.4); return true; }
        if (key is Key.OemMinus or Key.Subtract) { Pane?.ZoomBy(1 / 1.4); return true; }
        if (key is Key.D0 or Key.NumPad0) { Pane?.Reset(); return true; }
        return false;
    }
    private void Show(int index) { Selected = index; content.Content = new ZoomPane(workspace, paths[index]); position.Text = $"{index + 1} / {paths.Length}"; Say(null); }

    private void Say(string? text, bool error = false) { notice.Text = text; notice.Foreground = error ? new SolidColorBrush(Color.Parse("#FF9C9C")) : Brushes.White; noticeBack.IsVisible = !string.IsNullOrEmpty(text); }
    private async Task RunAsync(Func<ZoomPane, Task<string?>> action)
    {
        if (Pane is not { } pane) return;
        try
        {
            await pane.Image.LoadTask;
            if (pane.Image.Bytes is null) { Say(LinuxStrings.RemoteImages_RunAsync_1, true); return; }
            Say(await action(pane));
        }
        catch (Exception error) { Say(error.Message, true); }
    }
    private async Task<string?> SaveAsync(ZoomPane pane)
    {
        var bytes = pane.Image.Bytes!; var saved = await ImageActions.SaveAsync(TopLevel.GetTopLevel(this) ?? throw new InvalidOperationException(LinuxStrings.RemoteImages_SaveAsync_1), ImageActions.FileName(pane.Image.Path, bytes), bytes);
        return saved is null ? null : LinuxStrings.RemoteImages_SaveAsync_2(saved);
    }
    private async Task<string?> OpenWithAsync(ZoomPane pane) { await ImageActions.OpenWithAsync(ImageActions.FileName(pane.Image.Path, pane.Image.Bytes!), pane.Image.Bytes!); return LinuxStrings.RemoteImages_OpenWithAsync_1; }
    private async Task<string?> CopyAsync(ZoomPane pane) { await ImageActions.CopyAsync(TopLevel.GetTopLevel(this) ?? throw new InvalidOperationException(LinuxStrings.RemoteImages_SaveAsync_1), pane.Image.Bitmap!); return LinuxStrings.RemoteImages_CopyAsync_2; }
}
