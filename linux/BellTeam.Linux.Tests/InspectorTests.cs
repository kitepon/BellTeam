using Avalonia;
using Avalonia.Controls;
using Avalonia.Headless;
using Avalonia.Input;
using Avalonia.Media.Imaging;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class InspectorTests
{
    private static async Task<(MainWindow Window, LinuxWorkspace Workspace)> OpenAsync()
    {
        var workspace = new LinuxWorkspace(origin => new BellApi(origin, new FakeServer()));
        var window = new MainWindow(workspace, persistPlacement: false) { AutoRetry = false, AccountCheck = () => false };
        window.Show();
        await window.ConnectAsync("http://localhost:1/");
        await workspace.SelectAsync(workspace.Entries.Single());
        Dispatcher.UIThread.RunJobs();
        return (window, workspace);
    }
    private static bool Shown(MainWindow window) => window.GetVisualDescendants().OfType<ProfileView>().Single().IsEffectivelyVisible;

    // The crop sheet hands the server JPEG data URLs: the render at the variant's side and the kept source (the part of Core that cannot be shared, the encoder is the UI's).
    [Fact]
    public Task TheCropSheetEncodesAJpegOfTheVariantsSideAndKeepsTheSource() => Ui.Run(async () =>
    {
        var image = Swatch(300, 200);
        var view = new AvatarCropView(image, AvatarVariant.Small, null, wantsSelection: true);
        var outcome = view.TryUse();
        Assert.NotNull(outcome);
        Assert.StartsWith("data:image/jpeg;base64,", outcome.DataUrl);
        var render = await AvatarHost.DecodeAsync(outcome.DataUrl);
        Assert.Equal(new PixelSize(512, 512), render.PixelSize);
        Assert.NotNull(outcome.Selection);
        Assert.StartsWith("data:image/jpeg;base64,", outcome.Selection!.Source);
        Assert.Equal(new PixelSize(300, 200), (await AvatarHost.DecodeAsync(outcome.Selection.Source)).PixelSize);
        // Zoomed in, the kept crop covers less of the image than the whole of it.
        view.ZoomSlider.Value = 2;
        Assert.True(view.TryUse()!.Selection!.Crop.Width < 1);
    });

    [Fact]
    public Task ARowHiddenInAGroupTakesItsSeparatorWithItAndTheFirstShownRowHasNone() => Ui.Run(() =>
    {
        var first = new Border(); var second = new Border(); var group = new FormGroup(first, second);
        group.SetVisible(first, false);
        var lines = group.GetVisualDescendants().OfType<Border>().Where(border => border.Height == 1).ToArray();
        Assert.All(lines, line => Assert.False(line.IsVisible)); // only the second row is shown, and it is the first shown
        group.SetVisible(first, true);
        Assert.Single(lines, line => line.IsVisible);
        return Task.CompletedTask;
    });

    [Fact]
    public Task TheInspectorFollowsTheSelectionAndTheCtrlShiftIToggle() => Ui.Run(async () =>
    {
        var (window, workspace) = await OpenAsync();
        Assert.True(Shown(window));
        Assert.Contains(window.GetVisualDescendants().OfType<Button>(), button => AutomationName(button) == "メンバーを編集");
        window.KeyPressQwerty(PhysicalKey.I, RawInputModifiers.Control | RawInputModifiers.Shift);
        Dispatcher.UIThread.RunJobs();
        Assert.False(Shown(window));
        window.KeyPressQwerty(PhysicalKey.I, RawInputModifiers.Control | RawInputModifiers.Shift);
        Dispatcher.UIThread.RunJobs();
        Assert.True(Shown(window));
        window.Close(); workspace.Dispose();
    });

    [Fact]
    public Task AtTheNarrowestWindowTheThreeColumnsFitAndAPanelButtonWraps() => Ui.Run(async () =>
    {
        var (window, workspace) = await OpenAsync();
        var grid = window.GetVisualDescendants().OfType<Grid>().First(grid => grid.ColumnDefinitions.Count == 4);
        window.Width = 900; window.Height = 640; Dispatcher.UIThread.RunJobs();
        Assert.True(Shown(window));
        Assert.True(grid.ColumnDefinitions.Sum(column => column.ActualWidth) <= grid.Bounds.Width + 0.5);
        Assert.True(grid.ColumnDefinitions[3].ActualWidth >= 280);
        window.KeyPressQwerty(PhysicalKey.I, RawInputModifiers.Control | RawInputModifiers.Shift); Dispatcher.UIThread.RunJobs();
        Assert.Equal(340, grid.ColumnDefinitions[0].ActualWidth); // without the panel the sidebar has its own width back
        var button = InspectorUi.Bordered("Sitzung wirklich neu starten und das laufende Gespräch beenden");
        var line = (Control)button.Content!; // a button outside a window has no template, so its content is measured
        line.Measure(new Size(200, double.PositiveInfinity));
        Assert.True(line.DesiredSize.Width <= 200 && line.DesiredSize.Height > 30);
        window.Close(); workspace.Dispose();
    });

    [Fact]
    public Task TheNewMemberSheetHasItsSavePillAndEscapeClosesIt() => Ui.Run(async () =>
    {
        var (window, workspace) = await OpenAsync();
        window.ShowMemberSheet(); await window.EditorReady;
        Dispatcher.UIThread.RunJobs();
        var editor = Assert.IsType<MemberEditorView>(window.OpenEditor);
        Assert.True(editor.CanSave);
        var save = window.GetVisualDescendants().OfType<Button>().Single(button => AutomationName(button) == "保存");
        Assert.True(save.IsEffectivelyVisible && save.IsEnabled);
        window.KeyPressQwerty(PhysicalKey.Escape, RawInputModifiers.None);
        Dispatcher.UIThread.RunJobs();
        Assert.Null(window.OpenEditor);
        window.Close(); workspace.Dispose();
    });

    // a93 (Mac a91): a member's 「AIと操作」 has one button per chart that member made (createdBy); a tap asks the host to open that chart.
    [Fact]
    public Task AMembersChartButtonOpensThatChart() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("list")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var host = new ChartHost();
        var profile = new ProfileView(workspace) { Host = host };
        var window = new Window { Content = new ScrollViewer { Content = profile } }; window.Show();
        await workspace.SelectAsync(workspace.Entries.Single(entry => entry.Bot?.Id == "bot-trony"));
        Dispatcher.UIThread.RunJobs(); await profile.ChartsTask; Dispatcher.UIThread.RunJobs();
        var buttons = profile.GetVisualDescendants().OfType<Button>().Where(button => Avalonia.Automation.AutomationProperties.GetAutomationId(button)?.StartsWith("bot-lattice-chart-") == true).ToArray();
        var only = Assert.Single(buttons);
        Assert.Equal("工程表「Lattice組込」を開く", AutomationName(only));
        only.RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Button.ClickEvent));
        Assert.Equal("lattice", host.Opened);
        window.Close();
    });
    // Owner 2026-12-06: a chart with no tasks (counts.total == 0) gets no button on the profile.
    [Fact]
    public Task AnEmptyChartGetsNoProfileButton() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("list")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var profile = new ProfileView(workspace) { Host = new ChartHost() };
        var window = new Window { Content = new ScrollViewer { Content = profile } }; window.Show();
        await workspace.SelectAsync(workspace.Entries.Single(entry => entry.Bot?.Id == "bot-kiro"));
        Dispatcher.UIThread.RunJobs(); await profile.ChartsTask; Dispatcher.UIThread.RunJobs();
        var ids = profile.GetVisualDescendants().OfType<Button>().Select(button => Avalonia.Automation.AutomationProperties.GetAutomationId(button) ?? "").Where(id => id.StartsWith("bot-lattice-chart-")).ToArray();
        Assert.Equal(["bot-lattice-chart-call-bridge"], ids);
        window.Close();
    });
    // The Android member page has no inspector: the member editor itself carries the chart buttons.
    [Fact]
    public Task TheMemberEditorShowsTheMembersChartsWhenAskedTo() => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new LatticeFixture("list")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        string? opened = null;
        var window = new MemberEditorWindow(workspace, "bot-trony", openChart: id => opened = id); window.Show();
        await Task.Delay(1500); Dispatcher.UIThread.RunJobs();
        var only = Assert.Single(window.GetVisualDescendants().OfType<Button>(), button => Avalonia.Automation.AutomationProperties.GetAutomationId(button)?.StartsWith("bot-lattice-chart-") == true);
        only.RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Button.ClickEvent));
        Assert.Equal("lattice", opened);
        window.Close();
    });
    private sealed class ChartHost : IInspectorHost
    {
        public string? Opened;
        public void OpenSheet(string title, Control content) { }
        public void CloseSheet() { }
        public Window? OwnerWindow => null;
        public void EditMember(string id) { }
        public void EditRoom(string id) { }
        public void OpenChart(string projectId) => Opened = projectId;
        public Task<AvatarCropOutcome?> CropAsync(Bitmap image, AvatarVariant variant, AvatarCropRect? initialCrop, bool wantsSelection) => Task.FromResult<AvatarCropOutcome?>(null);
    }

    private static string? AutomationName(Control control) => Avalonia.Automation.AutomationProperties.GetName(control);
    private static Bitmap Swatch(int width, int height)
    {
        var bitmap = new WriteableBitmap(new PixelSize(width, height), new Vector(96, 96), Avalonia.Platform.PixelFormat.Bgra8888, Avalonia.Platform.AlphaFormat.Opaque);
        using var buffer = bitmap.Lock();
        var row = new byte[width * 4]; for (var x = 0; x < width; x++) { row[x * 4] = (byte)(x % 256); row[x * 4 + 1] = 90; row[x * 4 + 2] = 200; row[x * 4 + 3] = 255; }
        for (var y = 0; y < height; y++) System.Runtime.InteropServices.Marshal.Copy(row, 0, buffer.Address + y * buffer.RowBytes, row.Length);
        return bitmap;
    }
}
