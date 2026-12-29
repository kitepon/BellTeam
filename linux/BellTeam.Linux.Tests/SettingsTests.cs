using System.Net.Http.Json;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class SettingsTests
{
    private static string TempDirectory() => Directory.CreateTempSubdirectory("bellteam-settings-").FullName;

    [Fact]
    public Task ChangingMemberHarnessClearsSelectionsAndSavesOnlyExplicitEffort() => Ui.Run(async () =>
    {
        using var server = new MemberAiServer();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);

        async Task<(MemberEditorWindow Window, ComboBox Harness, ComboBox Model, ComboBox Effort)> OpenAsync()
        {
            var window = new MemberEditorWindow(workspace, "b1");
            window.Show();
            await window.InitializeAsync();
            await window.View.ModelLoad;
            Dispatcher.UIThread.RunJobs();
            var pickers = window.GetVisualDescendants().OfType<ModelPicker>().Single().GetVisualDescendants().OfType<ComboBox>().ToArray();
            return (window,
                pickers.Single(combo => AutomationProperties.GetName(combo) == "CLI"),
                pickers.Single(combo => AutomationProperties.GetName(combo) == "モデル"),
                pickers.Single(combo => AutomationProperties.GetName(combo) == "思考の深さ"));
        }

        var editor = await OpenAsync();
        Assert.Equal("GPT-6.2 Sol", Assert.IsType<FormOption>(editor.Model.SelectedItem).Label);
        Assert.Equal("medium", FormUi.SelectedId(editor.Effort));
        FormUi.SelectId(editor.Harness, "claude");
        Assert.Equal(new FormOption("", "CLIの既定"), editor.Model.SelectedItem);
        Assert.Equal(new FormOption("", "CLIの既定"), editor.Effort.SelectedItem);
        FormUi.SelectId(editor.Model, "sonnet");
        Assert.Equal(new FormOption("", "CLIの既定"), editor.Effort.SelectedItem);
        await editor.Window.View.SaveAsync();
        Assert.False(editor.Window.IsVisible);
        Assert.Equal(new Dictionary<string, string> { ["harness"] = "claude", ["model"] = "sonnet", ["reasoningEffort"] = "" }, Assert.Single(server.Patches));

        editor = await OpenAsync();
        Assert.Equal("claude", FormUi.SelectedId(editor.Harness));
        Assert.Equal("sonnet", FormUi.SelectedId(editor.Model));
        Assert.Equal(new FormOption("", "CLIの既定"), editor.Effort.SelectedItem);
        FormUi.SelectId(editor.Effort, "medium");
        Assert.Equal(new FormOption("medium", "中"), editor.Effort.SelectedItem);
        await editor.Window.View.SaveAsync();
        Assert.False(editor.Window.IsVisible);
        Assert.Equal(new Dictionary<string, string> { ["reasoningEffort"] = "medium" }, server.Patches[1]);

        editor = await OpenAsync();
        Assert.Equal(new FormOption("medium", "中"), editor.Effort.SelectedItem);
        editor.Window.Close();
    });

    private sealed class MemberAiServer : HttpMessageHandler
    {
        private readonly HttpMessageInvoker fallback = new(new FakeServer());
        private BotSettings bot = new() { Name = "Seat", Harness = "codex", Model = "gpt-6.2-sol", ReasoningEffort = "medium", ProfileText = "Profile" };
        public List<Dictionary<string, string>> Patches { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            switch (request.RequestUri!.AbsolutePath)
            {
                case "/api/bots/b1":
                    if (request.Method == HttpMethod.Patch)
                    {
                        var patch = (await request.Content!.ReadFromJsonAsync<Dictionary<string, string>>(cancellationToken: token))!;
                        Patches.Add(patch);
                        bot = bot with { Harness = patch.GetValueOrDefault("harness", bot.Harness), Model = patch.GetValueOrDefault("model", bot.Model), ReasoningEffort = patch["reasoningEffort"] };
                    }
                    return Reply(new BotSettingsResponse { Bot = bot });
                case "/api/models":
                    return Reply(new ModelsResponse { Models = new()
                    {
                        ["codex"] = new() { Models = [new() { Id = "gpt-6.2-sol", DisplayName = "GPT-6.2 Sol", Efforts = ["medium"] }], Efforts = ["medium"] },
                        ["claude"] = new() { Models = [new() { Id = "sonnet", DisplayName = "Sonnet", Efforts = ["medium"] }], Efforts = ["medium"], DefaultModel = "sonnet" }
                    } });
                default:
                    return await fallback.SendAsync(request, token);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) fallback.Dispose();
            base.Dispose(disposing);
        }

        private static HttpResponseMessage Reply(object body) => new() { Content = JsonContent.Create(body, options: BellApi.Json) };
    }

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
        Assert.Equal("Antigravity", Assert.IsType<FormOption>(combo.SelectedItem).Label);
        Assert.Equal("antigravity", picker.Apply(initial).Fields()["harness"]);
        window.Close();
        return Task.CompletedTask;
    });

    // gemini-web is developer-only: offered only when the server's /api/models lists it, or while the seat already uses it.
    [Fact]
    public Task GeminiWebIsOfferedOnlyWhenTheServerListsIt() => Ui.Run(() =>
    {
        var picker = new ModelPicker(new BotSettings { Name = "Seat", Harness = "codex" });
        var window = new Window { Content = picker }; window.Show();
        var combo = picker.GetVisualDescendants().OfType<ComboBox>().First();
        Assert.DoesNotContain("gemini-web", ((IEnumerable<FormOption>)combo.ItemsSource!).Select(option => option.Id));
        picker.ApplyCatalog(new() { ["gemini-web"] = new HarnessModels { Models = [], Efforts = [] } });
        var offered = ((IEnumerable<FormOption>)combo.ItemsSource!).Single(option => option.Id == "gemini-web");
        Assert.Equal("Gemini Web", offered.Label);
        FormUi.SelectId(combo, "gemini-web");
        Assert.Equal("gemini-web", picker.Apply(new BotSettings { Name = "Seat", Harness = "codex" }).Fields()["harness"]);
        window.Close();
        return Task.CompletedTask;
    });

    [Fact]
    public Task ASeatAlreadyOnGeminiWebKeepsItsOptionWithoutTheCatalog() => Ui.Run(() =>
    {
        var picker = new ModelPicker(new BotSettings { Name = "Seat", Harness = "gemini-web" });
        var window = new Window { Content = picker }; window.Show();
        var combo = picker.GetVisualDescendants().OfType<ComboBox>().First();
        Assert.Equal("Gemini Web", Assert.IsType<FormOption>(combo.SelectedItem).Label);
        window.Close();
        return Task.CompletedTask;
    });

    [Fact]
    public void CanonicalSixSectionsIncludeProhibitionRulesAndStandaloneStop()
    {
        var sections = SettingsPageInfo.Sections;
        Assert.Equal(7, sections.Length);
        Assert.Equal(["あなたとチーム", "AIとメンバー", "通知と表示", "接続と外部連携", "サーバー管理", "アカウントと端末引き継ぎ", null], sections.Select(s => s.Heading));
        Assert.Equal([SettingsPage.Profile, SettingsPage.Rules, SettingsPage.RatchetRules, SettingsPage.JobTitles], sections[0].Pages);
        Assert.Equal([SettingsPage.Ai, SettingsPage.Summary, SettingsPage.Terminals], sections[1].Pages);
        Assert.Equal([SettingsPage.Notifications, SettingsPage.Display], sections[2].Pages);
        Assert.Equal([SettingsPage.Connection, SettingsPage.Integrations, SettingsPage.Mcp], sections[3].Pages);
        Assert.Equal([SettingsPage.Retention, SettingsPage.Update, SettingsPage.Advanced], sections[4].Pages);
        Assert.Equal([SettingsPage.Billing, SettingsPage.About], sections[5].Pages);
        Assert.Equal([SettingsPage.Stop], sections[6].Pages);
    }

    // The create screen's 役職 write (PUT /api/bots/:id/job-title) needs the id the POST answered with.
    [Fact]
    public void ACreateAnswerCarriesTheNewMembersId() =>
        Assert.Equal("bot-new", System.Text.Json.JsonSerializer.Deserialize<BotSettingsResponse>("""{"bot":{"id":"bot-new","name":"新人","harness":"codex"}}""", BellApi.Json)!.Bot.Id);
}
