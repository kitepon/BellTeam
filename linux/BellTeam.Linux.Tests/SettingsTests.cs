using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class SettingsTests
{
    private static string TempDirectory() => Directory.CreateTempSubdirectory("bellteam-settings-").FullName;

    [Fact]
    public async Task TheNotificationSwitchWritesAndReadsSettingsStoreNotificationsEnabled()
    {
        var store = new SettingsStore(TempDirectory());
        var control = new StoredNotificationSwitch(store);
        Assert.False(control.Enabled); Assert.Equal("通知はオフです。", control.Status);
        await control.SetEnabledAsync(true);
        Assert.True(store.Load().NotificationsEnabled); Assert.Equal("アプリが起きている間だけ通知します。", control.Status);
        Assert.True(new StoredNotificationSwitch(store).Enabled);
    }

    [Fact]
    public Task TheSettingsPageRoutesFromTheMainWindowAndTheTerminalEditorOffersNoThisPc() => Ui.Run(async () =>
    {
        var workspace = new LinuxWorkspace(origin => new BellApi(origin, new FakeServer()));
        var window = new MainWindow(workspace, persistPlacement: false, settings: new SettingsStore(TempDirectory())) { AutoRetry = false };
        window.Show();
        await window.ConnectAsync("http://localhost:1/");
        window.ShowSettings(SettingsPage.About);
        await window.PageReady; Dispatcher.UIThread.RunJobs();
        Assert.Equal(SettingsPage.About, window.SettingsPageWindow!.Selected);
        Assert.Contains(window.GetVisualDescendants().OfType<TextBlock>(), text => text.Text == "アプリの版");
        // 16c reads the Windows OpenSSH host-key path, so the editor has neither the row nor an owned host.
        var editor = new TerminalEditorView(workspace, workspace.Terminals, null);
        Assert.DoesNotContain(editor.GetVisualDescendants().OfType<TextBlock>(), text => text.Text?.Contains("このPC") == true);
        Assert.False(workspace.Terminals.OwnsHost(new Terminal { TerminalId = "x", Host = "192.0.2.1", User = "u", Port = 22 }));
        editor.Dispose();
        window.Close(); workspace.Dispose();
    });

    // a318: the 固定 switch exists only when the server sent configurationLocked, and travels as the one changed field.
    [Fact]
    public Task TheLockSwitchIsHiddenWithoutTheFieldAndPatchesOnlyTheLockWhenToggled() => Ui.Run(() =>
    {
        var older = new BotSettings { Name = "ベル", Harness = "codex" };
        Assert.False(new ModelPicker(older).LockToggle.IsEffectivelyVisible);
        Assert.False(new ModelPicker(older).Apply(older).Fields().ContainsKey("configurationLocked"));
        var current = older with { ConfigurationLocked = false };
        var picker = new ModelPicker(current); var window = new Window { Content = picker }; window.Show();
        Assert.True(picker.LockToggle.IsEffectivelyVisible); Assert.False(picker.LockToggle.IsChecked);
        picker.LockToggle.IsChecked = true;
        var changes = picker.Apply(current).ChangesFrom(current);
        Assert.Equal(true, Assert.Single(changes).Value); Assert.Equal("configurationLocked", changes.Keys.Single());
        window.Close();
        return Task.CompletedTask;
    });

    // A read-only notice from an older server remains visible and is never sent back.
    [Fact]
    public Task ARetiredAiShowsItsNoticeAndIsNeverSent() => Ui.Run(() =>
    {
        const string text = "このメンバーのAIは使えなくなりました。ほかのAIへ切り替えてください。";
        var retired = new BotSettings { Name = "a", Harness = "antigravity", HarnessNotice = text };
        var picker = new ModelPicker(retired); var window = new Window { Content = picker }; window.Show();
        Assert.Contains(picker.GetVisualDescendants().OfType<TextBlock>(), line => line.Text == text);
        Assert.DoesNotContain("harnessNotice", picker.Apply(retired).Fields().Keys);
        window.Close();
        return Task.CompletedTask;
    });

    [Theory]
    [InlineData("codex")]
    [InlineData("antigravity")]
    public Task AntigravityCanBeSelectedForANewOrExistingMember(string savedHarness) => Ui.Run(() =>
    {
        var initial = new BotSettings { Name = "Seat", Harness = savedHarness };
        var picker = new ModelPicker(initial);
        var window = new Window { Content = picker }; window.Show();
        var combo = picker.GetVisualDescendants().OfType<ComboBox>().First();
        Assert.Equal(savedHarness, FormUi.SelectedId(combo));
        var options = Assert.IsAssignableFrom<IEnumerable<FormOption>>(combo.ItemsSource);
        Assert.Equal(["codex", "claude", "grok", "cursor", "antigravity"], options.Select(option => option.Id));
        FormUi.SelectId(combo, "antigravity");
        Assert.Equal(LinuxStrings.MemberHarness_Antigravity, Assert.IsType<FormOption>(combo.SelectedItem).Label);
        Assert.Equal("antigravity", picker.Apply(initial).Fields()["harness"]);
        window.Close();
        return Task.CompletedTask;
    });
}
