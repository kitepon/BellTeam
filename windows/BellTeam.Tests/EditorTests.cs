using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// The Mac member and room editors (PR 8): the wire of create and delete, the result texts, the AI section and the room pickers.
public sealed class EditorTests
{
    private const string TwoBots = """{"bots":[{"id":"bot-bell","name":"ベル","displayName":"ベル 開発","harness":"codex","model":"test-fast"},{"id":"bot-two","name":"ミカ","displayName":"ミカ","harness":"codex"}]}""";
    private const string BellProfile = """{"bot":{"id":"bot-bell","name":"ベル","harness":"codex","model":"test-fast"}}""";
    private static readonly ModelsResponse Catalog = new() { Models = new()
    {
        ["codex"] = new() { DefaultModel = "test-fast", Efforts = ["high"], Models = [new() { Id = "test-fast", Efforts = ["high"], Fast = true }, new() { Id = "test-normal", Efforts = [], Fast = false }] }
    } };

    // ---- wire ----
    [Fact]
    public async Task CreateSendsImageFieldsOnlyForTheVariantsChosenOrReset()
    {
        var bodies = new List<JsonElement>();
        using var api = new BellApi(new("http://localhost/"), new StubHandler(async (request, token) =>
        {
            Assert.Equal(HttpMethod.Post, request.Method); Assert.Equal("/api/bots", request.RequestUri!.AbsolutePath);
            bodies.Add(JsonDocument.Parse(await request.Content!.ReadAsStringAsync(token)).RootElement.Clone());
            return StubHandler.Json("""{"bot":{"id":"bot-new","name":"新人","harness":"codex"}}""", HttpStatusCode.Created);
        }));
        var management = new ManagementApi(api); var settings = new BotSettings { Name = "新人", Harness = "codex" };
        await management.CreateBotAsync(settings);
        var crop = new AvatarCropRect(0.1, 0.2, 0.5, 0.5);
        await management.CreateBotAsync(settings, BotImageFields.From(AvatarVariant.Small, new AvatarSelection("data:image/jpeg;base64,AAAA", "data:image/jpeg;base64,BBBB", crop)), BotImageFields.Cleared(AvatarVariant.Large));
        Assert.False(bodies[0].TryGetProperty("avatar", out _)); Assert.False(bodies[0].TryGetProperty("avatarLarge", out _)); Assert.Equal("新人", bodies[0].GetProperty("name").GetString());
        Assert.Equal("data:image/jpeg;base64,AAAA", bodies[1].GetProperty("avatar").GetString()); Assert.Equal("data:image/jpeg;base64,BBBB", bodies[1].GetProperty("avatarSource").GetString());
        Assert.Equal(0.5, bodies[1].GetProperty("avatarCrop").GetProperty("width").GetDouble());
        Assert.Equal("", bodies[1].GetProperty("avatarLarge").GetString()); Assert.Equal("", bodies[1].GetProperty("avatarLargeSource").GetString()); Assert.Equal(JsonValueKind.Null, bodies[1].GetProperty("avatarLargeCrop").ValueKind);
    }

    [Fact]
    public async Task MemberDeletionIsOneDeleteAndTheListDecidesWhenItIsDone()
    {
        var deletes = 0; var listed = true;
        using var workspace = Stubbed((request, _) =>
        {
            if (request.Method == HttpMethod.Delete) { deletes++; Assert.Equal("/api/bots/bot-bell", request.RequestUri!.AbsolutePath); return StubHandler.Json("""{"deleting":"bot-bell"}""", HttpStatusCode.Accepted); }
            return null;
        }, () => listed ? TwoBots : """{"bots":[]}""");
        await workspace.ConnectAsync("http://localhost", listen: false);
        await workspace.RequestBotDeletionAsync("bot-bell");
        Assert.True(workspace.BotDeletionPending("bot-bell"));
        Assert.False(await workspace.ConfirmBotDeletionAsync("bot-bell")); Assert.True(workspace.BotDeletionPending("bot-bell"));
        listed = false;
        Assert.True(await workspace.ConfirmBotDeletionAsync("bot-bell")); Assert.False(workspace.BotDeletionPending("bot-bell"));
        Assert.Equal(1, deletes);
    }

    [Fact]
    public async Task OperationFailureNamesTheUnknownOutcomeOnlyWhenTheServerMayHaveActed()
    {
        Assert.StartsWith("操作の結果を確認できませんでした。再操作する前に、現在の状態を更新して確認してください。", EditorText.Failure(new HttpRequestException("切れた")));
        Assert.StartsWith("操作の結果を確認できませんでした。", EditorText.Failure(new BellApiException("内部エラー", HttpStatusCode.InternalServerError)));
        Assert.Equal("入力が正しくありません。", EditorText.Failure(new BellApiException("入力が正しくありません。", HttpStatusCode.BadRequest)));
        Assert.StartsWith("接続が切れ、保存結果を確認できませんでした。やり直す前にルーム一覧を確認してください。", EditorText.RoomSaveFailure(new HttpRequestException("切れた")));
        Assert.StartsWith("保存結果を確認できませんでした。やり直す前にルーム一覧を確認してください。", EditorText.RoomSaveFailure(new BellApiException("読み取れません")));
        await Task.CompletedTask;
    }

    [Fact]
    public void RunningWordKeepsItsStemAndOnlyTheTrailingDotsChange()
    {
        Assert.Equal("Moonwalking.", DotsText.Frame("Moonwalking…", 1));
        Assert.Equal("Moonwalking...", DotsText.Frame("Moonwalking...", 3));
    }

    [Theory]
    [InlineData("codex", "supported")]
    [InlineData("grok", "supported")]
    [InlineData("codex", "unsupported")]
    [InlineData("codex", null)]
    public void MachineSeatConversationSeparatesCapabilityPreferencesAndObservedValues(string harness, string? capabilityStatus)
    {
        RunSta(() =>
        {
            var modeWrites = 0;
            var inspectionReads = 0;
            var chats = 0;
            var effective = false;
            var appliedLive = false;
            string? savedPatch = null;
            var bots = $$"""{"bots":[{"id":"bot-bell","name":"ベル","displayName":"ベル","harness":"{{harness}}","model":"test-fast","reasoningEffort":"high"}]}""";
            using var workspace = Stubbed((request, _) =>
            {
                switch (request.RequestUri!.AbsolutePath)
                {
                    case "/api/bots/bot-bell" when request.Method == HttpMethod.Patch:
                        savedPatch = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                        return StubHandler.Json(BellProfile);
                    case "/api/bots/bot-bell/messages":
                        chats++;
                        return StubHandler.Json(ApiTests.Page);
                    case "/api/bots/bot-bell/seat-capabilities":
                        return capabilityStatus is null ? StubHandler.Json("{}", HttpStatusCode.NotFound) : StubHandler.Json(
                            JsonSerializer.Serialize(new
                            {
                                schema = "bellteam.seat-capabilities.v1",
                                seat = new { state = "idle", temporary_availability = "available" },
                                capabilities = new { mode_selection = new { status = capabilityStatus }, inspection = new { status = capabilityStatus }, stream_read = new { status = "supported" }, review = new { status = "unavailable" } }
                            }));
                    case "/api/bots/bot-bell/seat-inspection":
                        inspectionReads++;
                        return StubHandler.Json(effective
                            ? """{"interactionMode":"plan","runtimeMode":"supervised","effective":{"model":"observed-model","effort":"medium","mode":"plan","auto_approve":false}}"""
                            : """{"interactionMode":"plan","runtimeMode":"supervised","effective":null}""");
                    case "/api/bots/bot-bell/seat-control":
                        modeWrites++;
                        return StubHandler.Json(appliedLive ? """{"ok":true,"appliedLive":true}""" : """{"ok":true,"appliedLive":false}""");
                    default:
                        return null;
                }
            }, () => bots);

            var bar = new SeatControlBar();
            workspace.PropertyChanged += (_, args) =>
            {
                if (args.PropertyName is nameof(Workspace.Selected) or nameof(Workspace.Connected))
                    bar.Attach(workspace, workspace.Connected && workspace.Selected is { Target.IsRoom: false } member ? member.Target.Id : null);
            };
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            Await(workspace.SelectAsync(workspace.Entries.Single(entry => !entry.Target.IsRoom)));
            Button Find(string label) => Buttons(bar).Single(button => Equals(button.Content, label));
            bool Shows(string text) => Texts(bar).Any(line => line.Text.Contains(text, StringComparison.Ordinal));
            void Click(string label)
            {
                var button = Find(label);
                Assert.True(button.IsEnabled);
                button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                Pump();
            }

            Assert.Equal(Visibility.Visible, bar.Visibility);
            Assert.True(chats > 0);
            var supported = capabilityStatus == "supported";
            Assert.Equal(supported && harness == "codex", Find("Plan オフ").Visibility == Visibility.Visible);
            Assert.Equal(supported, Find("Turbo").Visibility == Visibility.Visible);
            Assert.True(Shows("Plan オフ") && Shows("Turbo")); // switchable or not, the saved modes are always readable
            Assert.True(Find("席の状態").IsEnabled);
            Click("席の状態");
            if (capabilityStatus is not null)
            {
                Assert.True(Shows("席の稼働状態 · 稼働中"));
                Assert.True(Shows("実行履歴の読み取り · 対応"));
                Assert.True(Shows("レビュー · 確認できない"));
            }
            Click("席の状態");
            if (!supported)
            {
                if (capabilityStatus is null) Assert.True(Shows("このサーバーでは席操作の対応状況を取得できません"));
                else Assert.False(Shows("未対応です"));
                Await(workspace.Management.GetBotAsync("bot-bell"));
                Await(workspace.Management.SaveBotAsync("bot-bell", new() { ["profileText"] = "normal profile" }));
                Assert.Equal("""{"profileText":"normal profile"}""", savedPatch);
                Assert.Equal(0, modeWrites);
                Assert.Equal(0, inspectionReads);
            }
            else
            {
                if (harness == "grok") Assert.Contains("GrokはPlanモードに未対応", Texts(bar).Single(line => line.Text == "Plan オフ").ToolTip as string);
                Click("Turbo");
                Assert.True(Shows("設定を保存しました。稼働中の席への反映は確認できていません"));
                appliedLive = true;
                Click("Turbo");
                Assert.True(Shows("稼働中の席に変更を送りました"));
                Assert.Equal(2, modeWrites);

                Click("席の状態");
                Assert.True(Shows("保存設定: test-fast"));
                Assert.True(Shows("実効モデル: 未確認"));
                effective = true;
                Click("更新");
                Assert.True(Shows("実効モデル: observed-model"));
                Assert.Equal(3, inspectionReads);
            }

            if (harness == "codex")
            {
                Click($"test-fast · {EffortText.Label("high")}");
                var pickers = Descendants<ComboBox>(bar).ToArray();
                Assert.Equal("high", pickers[1].SelectedValue);
                pickers[0].SelectedValue = "test-normal";
                Assert.Equal("", pickers[1].SelectedValue);
                Assert.False(Assert.Single(Descendants<CheckBox>(bar)).IsEnabled);
                Assert.True(Shows("このモデルはファストモードに対応していません"));
                pickers[0].SelectedValue = "test-fast";
                Assert.Equal("", pickers[1].SelectedValue);
                Assert.True(Assert.Single(Descendants<CheckBox>(bar)).IsEnabled);
                Click("保存");
                Assert.Equal("""{"model":"test-fast","reasoningEffort":""}""", savedPatch);
            }

            Await(workspace.SelectAsync(workspace.Entries.First(entry => entry.Target.IsRoom)));
            Assert.Equal(Visibility.Collapsed, bar.Visibility);
        });
    }

    // ---- the member editor ----
    [Fact]
    public void LostDeleteAnswerLeavesTheConfirmExitAndNeverSendsAgain()
    {
        RunSta(() =>
        {
            var deletes = 0;
            using var workspace = Stubbed((request, _) => { if (request.Method == HttpMethod.Delete) { deletes++; throw new HttpRequestException("接続が切れました。"); } return null; }, () => TwoBots);
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var editor = new MemberEditorView(workspace, "bot-bell"); Await(editor.InitializeAsync());
            editor.AskDelete(); Assert.True(editor.AlertOpen);
            var alert = Texts(editor).Select(text => text.Text).ToArray();
            Assert.Contains("「ベル 開発」を削除しますか？", alert); Assert.Contains(EditorText.MemberDeleteMessage, alert); Assert.Contains(EditorText.MemberDeleteFooter, alert);
            Assert.Equal(new[] { "削除", "キャンセル" }, Buttons(editor).Where(button => button.Content is "削除" or "キャンセル").Select(button => (string)button.Content).ToArray());
            Await(editor.DeleteAsync());
            Assert.Equal(1, deletes); Assert.Contains(EditorText.DeleteUnconfirmed, Texts(editor).Select(text => text.Text));
            Assert.Contains(Texts(editor), text => text.Text.StartsWith("操作の結果を確認できませんでした。再操作する前に、現在の状態を更新して確認してください。"));
            Assert.False(editor.CanSave); Assert.Equal("閉じる", editor.CloseLabel);
            Assert.DoesNotContain(Buttons(editor), button => System.Windows.Automation.AutomationProperties.GetName(button) == "メンバーを削除"); Assert.Contains(Buttons(editor), button => button.Content as string == "削除結果を確認");
            Await(editor.DeleteAsync()); Assert.Equal(1, deletes);
            Await(editor.ConfirmDeletionAsync());
            Assert.Contains(EditorText.DeleteStillListed, Texts(editor).Select(text => text.Text)); Assert.Equal(1, deletes);
            editor.Dispose();
        });
    }

    [Fact]
    public void AcceptedDeleteShowsTheAcceptedTextUntilTheMemberLeavesTheList()
    {
        RunSta(() =>
        {
            var listed = true;
            using var workspace = Stubbed((request, _) => request.Method == HttpMethod.Delete ? StubHandler.Json("""{"deleting":"bot-bell"}""", HttpStatusCode.Accepted) : null, () => listed ? TwoBots : """{"bots":[{"id":"bot-two","name":"ミカ","displayName":"ミカ"}]}""");
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var editor = new MemberEditorView(workspace, "bot-bell"); var closed = 0; editor.Closer = () => closed++; Await(editor.InitializeAsync());
            Await(editor.DeleteAsync());
            Assert.Contains(EditorText.DeletePending, Texts(editor).Select(text => text.Text)); Assert.Equal("閉じる", editor.CloseLabel); Assert.False(editor.CanSave); Assert.Equal(0, closed);
            listed = false; Await(workspace.RefreshManagementAsync());
            Assert.Equal(1, closed); editor.Dispose();
        });
    }

    [Theory]
    [InlineData("confirmed")]
    [InlineData("different")]
    [InlineData("unconfirmed")]
    public void SaveWithoutAnAnswerReadsTheServerBackAndNeverSendsAgain(string reading)
    {
        RunSta(() =>
        {
            var patches = 0;
            using var workspace = Stubbed((request, _) =>
            {
                if (request.Method == HttpMethod.Patch) { patches++; throw new HttpRequestException("接続が切れました。"); }
                if (request.RequestUri!.AbsolutePath == "/api/bots/bot-bell" && patches > 0)
                    return reading switch { "confirmed" => StubHandler.Json("""{"bot":{"id":"bot-bell","name":"ベル改","harness":"codex","model":"test-fast"}}"""), "different" => StubHandler.Json(BellProfile), _ => throw new HttpRequestException("読めません。") };
                return null;
            }, () => TwoBots);
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var editor = new MemberEditorView(workspace, "bot-bell"); Await(editor.InitializeAsync());
            Named<TextBox>(editor, "名前").Text = "ベル改"; Await(editor.SaveAsync());
            Assert.Equal(1, patches);
            var texts = Texts(editor).Select(text => text.Text).ToArray();
            if (reading == "confirmed") { Assert.Contains(EditorText.SaveConfirmed, texts); Assert.Equal("閉じる", editor.CloseLabel); Assert.DoesNotContain(Buttons(editor), button => button.Content as string == "保存結果を確認"); }
            else
            {
                Assert.Equal("キャンセル", editor.CloseLabel); var confirm = Buttons(editor).Single(button => button.Content as string == "保存結果を確認");
                if (reading == "different") Assert.Contains(EditorText.SaveDifferent, texts); else Assert.Contains(texts, text => text.StartsWith("保存結果を確認できませんでした。入力は残しています。\n"));
                Assert.Equal("ベル改", Named<TextBox>(editor, "名前").Text);
                Await(editor.ConfirmSaveAsync()); Assert.Equal(1, patches);
            }
            editor.Dispose();
        });
    }

    [Fact]
    public void NameIsRequiredWithTheMacText()
    {
        RunSta(() =>
        {
            using var workspace = Stubbed((_, _) => null, () => TwoBots);
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var editor = new MemberEditorView(workspace, null); Await(editor.InitializeAsync()); Await(editor.ReadyTask);
            Await(editor.SaveAsync());
            Assert.Equal("名前を入力してください。", editor.ErrorText); Assert.Contains("名前を入力してください。", Texts(editor).Select(text => text.Text)); editor.Dispose();
        });
    }

    [Theory]
    [InlineData("general", false)]
    [InlineData("coordinator", true)]
    [InlineData("", true)]
    public void CreateScreenShowsTheJobTitleChoiceAndWritesItOnlyWhenItDiffersFromGeneral(string choice, bool assigned)
    {
        RunSta(() =>
        {
            var writes = new List<string>(); string? postBody = null;
            using var workspace = Stubbed((request, _) =>
            {
                var path = request.RequestUri!.AbsolutePath;
                if (path == "/api/job-titles") return StubHandler.Json("""{"version":1,"titles":[{"id":"coordinator","name":"統括","rules":""},{"id":"general","name":"一般","rules":""}]}""");
                if (path == "/api/bots" && request.Method == HttpMethod.Post) { postBody = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult(); return StubHandler.Json("""{"bot":{"id":"bot-new","name":"新人","harness":"codex"}}""", HttpStatusCode.Created); }
                if (path.EndsWith("/job-title")) { writes.Add(request.Method + " " + path + " " + request.Content!.ReadAsStringAsync().GetAwaiter().GetResult()); return StubHandler.Json("{}"); }
                return null;
            }, () => TwoBots);
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var editor = new MemberEditorView(workspace, null); Await(editor.InitializeAsync()); Await(editor.ReadyTask);
            var picker = Named<ComboBox>(editor, "役職");
            Assert.True(picker.IsEnabled); Assert.Equal("general", picker.SelectedValue);
            Named<TextBox>(editor, "名前").Text = "新人"; picker.SelectedValue = choice;
            Await(editor.SaveAsync());
            Assert.NotNull(postBody); Assert.DoesNotContain("jobTitle", postBody);
            Assert.Equal(assigned ? [$"PUT /api/bots/bot-new/job-title {{\"jobTitleId\":\"{choice}\"}}"] : [], writes);
            editor.Dispose();
        });
    }

    [Fact]
    public void NewMemberShowsTheImageSectionAndEditShowsTheDeleteSection()
    {
        RunSta(() =>
        {
            using var workspace = Stubbed((_, _) => null, () => TwoBots);
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var created = new MemberEditorView(workspace, null); Await(created.InitializeAsync());
            var labels = Buttons(created).Select(button => button.Content as string ?? ((button.Content as StackPanel)?.Children.OfType<TextBlock>().LastOrDefault()?.Text)).ToArray();
            Assert.Contains("小画像を再調整", labels); Assert.Contains("大画像を再調整", labels); Assert.Contains("大画像を変更", labels); Assert.Contains("小画像を変更", labels);
            Assert.Contains(EditorText.ImagesNeedServerUpdate, Texts(created).Select(text => text.Text)); Assert.DoesNotContain("メンバーを削除", labels);
            Assert.All(new[] { "小画像を再調整", "大画像を再調整" }, label => Assert.False(Buttons(created).Single(button => button.Content as string == label).IsEnabled));
            var edited = new MemberEditorView(workspace, "bot-bell"); Await(edited.InitializeAsync());
            Assert.DoesNotContain(Buttons(edited), button => button.Content as string == "小画像を再調整"); Assert.Contains(Buttons(edited), button => System.Windows.Automation.AutomationProperties.GetName(button) == "メンバーを削除");
            Assert.Equal("キャンセル", edited.CloseLabel); Assert.Equal("保存", edited.SaveLabel);
            created.Dispose(); edited.Dispose();
        });
    }

    // ---- the AI section ----
    [Fact]
    public void ASavedModelNotInTheCatalogIsShownAsOtherWithItsIdAndTheSavedEffortKeepsItsLabel()
    {
        RunSta(() =>
        {
            var original = new BotSettings { Name = "ベル", Harness = "codex", Model = "my-own-model", ReasoningEffort = "ultra" };
            var picker = new ModelPicker(original); using var api = CatalogApi(); Await(picker.LoadAsync(new(api), CancellationToken.None));
            var combos = LogicalTree.Find<ComboBox>(picker).ToArray();
            Assert.Equal("__custom__", combos[1].SelectedValue); Assert.Equal("その他", ((FormOption)combos[1].SelectedItem).Label);
            var custom = Named<TextBox>(picker, "モデルID"); Assert.Equal("my-own-model", custom.Text);
            Assert.Equal(new[] { "CLIの既定", "高", "ultra（現在の設定）" }, combos[2].ItemsSource.Cast<FormOption>().Select(option => option.Label).ToArray()); Assert.Equal("ultra", combos[2].SelectedValue);
            Assert.Empty(picker.Apply(original).ChangesFrom(original));
            custom.Text = "other-id"; Assert.Equal("other-id", picker.Apply(original).Model);
            custom.Text = " "; Assert.Equal(EditorText.FastCustomEmpty, picker.FastReason.Text); Assert.Equal(Visibility.Visible, picker.FastReason.Visibility);
            Assert.Equal("モデルIDを入力してください。", Assert.Throws<ArgumentException>(() => picker.Apply(original)).Message);
        });
    }

    [Fact]
    public void GeminiWebAppearsInThePickerOnlyWhenTheServerCatalogReturnsIt()
    {
        RunSta(() =>
        {
            ModelsResponse Listing(bool geminiWeb)
            {
                var empty = new HarnessModels { Models = [], Efforts = [] };
                return new() { Models = geminiWeb ? new() { ["codex"] = empty, ["gemini-web"] = empty } : new() { ["codex"] = empty } };
            }
            string[] Ids(bool geminiWeb)
            {
                var picker = new ModelPicker(new() { Name = "ベル", Harness = "codex" });
                using var api = new BellApi(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(StubHandler.Json(JsonSerializer.Serialize(Listing(geminiWeb), BellApi.Json)))));
                Await(picker.LoadAsync(new(api), CancellationToken.None));
                return LogicalTree.Find<ComboBox>(picker).First().ItemsSource.Cast<FormOption>().Select(option => option.Id).ToArray();
            }
            Assert.DoesNotContain("gemini-web", Ids(false));
            Assert.Equal("gemini-web", Ids(true).Last());
            Assert.Equal("Gemini Web", BotProfileText.HarnessName("gemini-web"));
            Assert.Equal("OpenCode", BotProfileText.HarnessName("opencode"));
            Assert.Equal("OpenCode", SeatApprovalText.Source(new SeatApproval { Id = "a", BotId = "b", Harness = "opencode" }));
            Assert.Equal("gemini", BotProfileText.HarnessName("gemini"));
        });
    }

    [Fact]
    public void OpenCodeIsOfferedOnlyWhenTheCatalogListsItAndASavedChoiceTakesItsName()
    {
        RunSta(() =>
        {
            FormOption[] Harnesses(string saved, bool listed)
            {
                var empty = new HarnessModels { Models = [], Efforts = [] };
                var response = new ModelsResponse { Models = listed ? new() { ["codex"] = empty, ["opencode"] = empty } : new() { ["codex"] = empty } };
                var picker = new ModelPicker(new() { Name = "ベル", Harness = saved });
                using var api = new BellApi(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(StubHandler.Json(JsonSerializer.Serialize(response, BellApi.Json)))));
                Await(picker.LoadAsync(new(api), CancellationToken.None));
                return LogicalTree.Find<ComboBox>(picker).First().ItemsSource.Cast<FormOption>().ToArray();
            }
            Assert.DoesNotContain(Harnesses("codex", false), option => option.Id == "opencode");
            Assert.Equal(new FormOption("opencode", "OpenCode"), Harnesses("codex", true).Last());
            Assert.Equal("OpenCode", Harnesses("opencode", true).Single(option => option.Id == "opencode").Label);
        });
    }

    [Fact]
    public void FastModeReasonsFollowTheMacOrder()
    {
        var selection = new ModelSelection("codex", "", "");
        Assert.Equal("モデル候補を読み込めませんでした。", selection.FastUnavailableReason);
        selection.SetCatalog(new() { ["codex"] = new HarnessModels { Models = [new() { Id = "a", Efforts = [], Fast = false }], Efforts = [] } });
        Assert.Equal("既定モデルの対応を確認できません。", selection.FastUnavailableReason);
        selection.SelectModel("a"); Assert.Equal("このモデルはファストモードに対応していません。", selection.FastUnavailableReason);
        selection.SelectModel("unlisted"); Assert.Null(selection.FastUnavailableReason);
        selection.SetCatalog(new() { ["codex"] = new HarnessModels { Models = [], Efforts = [], FastUnavailable = new() { Code = "X", Message = "アカウントの都合です。" }, Error = null } }); Assert.Equal("アカウントの都合です。", selection.FastUnavailableReason);
        selection.SetCatalog(new() { ["codex"] = new HarnessModels { Models = [], Efforts = [], Error = new() { Code = "E", Message = "一覧を作れません。" }, FastUnavailable = new() { Code = "X", Message = "アカウントの都合です。" } } }); Assert.Equal("一覧を作れません。", selection.FastUnavailableReason);
        // /api/models words a missing CLI in Japanese only: the app says it in its own language.
        selection.SetCatalog(new() { ["codex"] = new HarnessModels { Models = [], Efforts = [], Error = new() { Code = "HARNESS_NOT_INSTALLED", Message = "server words" } } });
        Assert.True(selection.CliMissing); Assert.NotEqual("server words", selection.FastUnavailableReason); Assert.Contains("Codex", selection.FastUnavailableReason);
        RunSta(() => { var picker = new ModelPicker(new() { Name = "ベル", Harness = "codex" }); Assert.Equal("モデル候補を読み込んでいます。", picker.FastReason.Text); Assert.False(picker.FastToggle.IsEnabled); });
    }

    // a317: the 固定 switch exists only when the server sent configurationLocked, and travels as the one changed field.
    [Fact]
    public void TheLockSwitchIsHiddenWithoutTheFieldAndPatchesOnlyTheLockWhenToggled()
    {
        RunSta(() =>
        {
            var older = new BotSettings { Name = "ベル", Harness = "codex" };
            Assert.Equal(System.Windows.Visibility.Collapsed, ((System.Windows.UIElement)new ModelPicker(older).LockRow.Parent).Visibility);
            Assert.False(new ModelPicker(older).Apply(older).Fields().ContainsKey("configurationLocked"));
            var current = older with { ConfigurationLocked = false };
            var picker = new ModelPicker(current);
            Assert.Equal(System.Windows.Visibility.Visible, ((System.Windows.UIElement)picker.LockRow.Parent).Visibility); Assert.False(picker.LockToggle.IsChecked);
            picker.LockToggle.IsChecked = true;
            var changes = picker.Apply(current).ChangesFrom(current);
            Assert.Equal(true, Assert.Single(changes).Value); Assert.Equal("configurationLocked", changes.Keys.Single());
        });
    }

    // ---- the room editor ----
    [Fact]
    public void RoomHeaderIsTheSenderElseTheBot()
    {
        Member Who(string id) => new() { Id = id, Name = id };
        TimelineMessage Row(Member? sender, Member? bot, string direction = "incoming") => new() { Id = "m", At = DateTimeOffset.Now, Direction = direction, Sender = sender, Bot = bot };
        Assert.Equal("a", Row(Who("a"), Who("b")).HeaderMember!.Id); Assert.Equal("b", Row(null, Who("b")).HeaderMember!.Id); Assert.Equal("a", Row(Who("a"), null).HeaderMember!.Id);
        Assert.Equal("b", Row(Who("user"), Who("b"), "outgoing").HeaderMember!.Id);
    }

    [Fact]
    public void RoomHeaderAddsTheAssignment()
    {
        Bot Read(string extra) => System.Text.Json.JsonSerializer.Deserialize<Bot>($$"""{"id":"b","name":"アニス","displayName":"アニス BellTeam Windows"{{extra}}}""", BellApi.Json)!;
        Assert.Equal("アニス（BellTeam Windows）", Read(""","assignment":" BellTeam Windows ","position":"old" """).RoomHeader);
        Assert.Equal("アニス（担当）", Read(""","position":"担当" """).RoomHeader); // an older server sends position only
        Assert.Equal("アニス", Read(""","assignment":"  ","position":"old" """).RoomHeader);
        Assert.Equal("アニス", Read("").RoomHeader);
    }

    [Fact]
    public void PeerRowReadsSenderArrowRecipient()
    {
        TimelineMessage Row(string direction) => new() { Id = "p", At = DateTimeOffset.Now, Kind = "peer", Direction = direction, PeerName = "ハル" };
        Assert.Equal("ハル → ユキ", Timeline.PeerRoute(Row("received"), "ユキ", "ハル")); Assert.Equal("ユキ → ハル", Timeline.PeerRoute(Row("sent"), "ユキ", "ハル"));
        Assert.Equal("資料の草稿", System.Text.Json.JsonSerializer.Deserialize<TimelineMessage>("""{"id":"p","at":"2026-12-04T00:00:00Z","kind":"peer","requestSummary":"資料の草稿"}""", BellApi.Json)!.RequestSummary); Assert.Null(System.Text.Json.JsonSerializer.Deserialize<TimelineMessage>("""{"id":"p","at":"2026-12-04T00:00:00Z","kind":"peer"}""", BellApi.Json)!.RequestSummary);
    }

    [Fact]
    public void RoomDefaultRecipientCaptionNamesTheChosenMembersRole()
    {
        RunSta(() =>
        {
            using var workspace = Stubbed((request, _) => request.RequestUri!.AbsolutePath == "/api/rooms/room-work" ? StubHandler.Json("""{"room":{"id":"room-work","name":"作業部屋","purpose":"開発","memberIds":["bot-bell","bot-two"]}}""") : null, () => """{"bots":[{"id":"bot-bell","name":"ベル","position":"開発","displayName":"ベル 開発"},{"id":"bot-two","name":"ミカ","position":"調査担当","displayName":"ミカ 調査担当"}]}""");
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var editor = new RoomEditorView(workspace, "room-work"); Await(editor.InitializeAsync());
            Assert.Contains("（開発）", editor.DefaultCaption);
            editor.DefaultPicker.SelectedValue = "bot-two"; Assert.Contains("（調査担当）", editor.DefaultCaption); Assert.DoesNotContain("統括", editor.DefaultCaption);
            editor.Dispose();
        });
    }

    private static void Tap(DependencyObject root, string name) => Buttons(root).Single(button => System.Windows.Automation.AutomationProperties.GetName(button) == name).RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));

    // Mac RoomEditor: the room's members with a remove row each, a search over the others, and a plus row each; the saved ids are the same as before.
    [Fact]
    public void RoomMembersAreSearchedAddedAndRemovedAndSaveTheSameIds()
    {
        RunSta(() =>
        {
            const string Bots = """{"bots":[{"id":"bot-bell","name":"ベル","position":"開発","displayName":"ベル 開発"},{"id":"bot-two","name":"ミカ","position":"調査担当","displayName":"ミカ 調査担当"},{"id":"bot-three","name":"ナナ","position":"資料集め","displayName":"ナナ 資料集め"}]}""";
            string? body = null;
            using var workspace = Stubbed((request, _) =>
            {
                if (request.RequestUri!.AbsolutePath == "/api/rooms/room-work" && request.Method == HttpMethod.Get) return StubHandler.Json("""{"room":{"id":"room-work","name":"作業部屋","purpose":"開発","memberIds":["bot-bell"]}}""");
                if (request.Method == HttpMethod.Patch) { body = request.Content!.ReadAsStringAsync().GetAwaiter().GetResult(); return StubHandler.Json("""{"room":{"id":"room-work","name":"作業部屋","purpose":"開発","memberIds":["bot-two"]}}"""); }
                return null;
            }, () => Bots);
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var editor = new RoomEditorView(workspace, "room-work"); Await(editor.InitializeAsync());
            string[] Tapped() => Buttons(editor).Select(button => System.Windows.Automation.AutomationProperties.GetName(button)).Where(name => name.EndsWith("を外す") || name.EndsWith("を加える")).ToArray();
            Assert.Contains(Texts(editor), text => text.Text == "参加メンバー（1人）"); Assert.Equal(new[] { "ベル 開発を外す" }, Tapped());
            // The others stay folded until the owner opens the list or searches (the count is the others only).
            Assert.Contains(Buttons(editor), button => System.Windows.Automation.AutomationProperties.GetName(button) == "すべてのメンバーから選ぶ（2人）");
            var search = Named<TextBox>(editor, "名前や担当で探す");
            search.Text = "調査"; Assert.Equal(new[] { "ベル 開発を外す", "ミカ 調査担当を加える" }, Tapped());
            search.Text = "ZZZ"; Assert.Equal(new[] { "ベル 開発を外す" }, Tapped()); Assert.Contains(Texts(editor), text => text.Text == "見つかりません");
            search.Text = ""; Assert.Contains(Buttons(editor), button => System.Windows.Automation.AutomationProperties.GetName(button) == "すべてのメンバーから選ぶ（2人）");
            Tap(editor, "すべてのメンバーから選ぶ（2人）"); Assert.Equal(new[] { "ベル 開発を外す", "ミカ 調査担当を加える", "ナナ 資料集めを加える" }, Tapped());
            Tap(editor, "ミカ 調査担当を加える"); Assert.Contains(Texts(editor), text => text.Text == "参加メンバー（2人）"); Assert.Equal(new[] { "ベル 開発を外す", "ミカ 調査担当を外す", "ナナ 資料集めを加える" }, Tapped());
            // The saved ids are the members in the room.
            Tap(editor, "ベル 開発を外す");
            Await(editor.SaveAsync());
            Assert.Equal("""{"memberIds":["bot-two"]}""", body);
            editor.Dispose();
            var empty = new RoomEditorView(workspace, null); Await(empty.InitializeAsync());
            Assert.Contains(Texts(empty), text => text.Text == "参加メンバー（0人）"); Assert.Contains(Texts(empty), text => text.Text == "まだ誰もいません。下から追加してください。"); empty.Dispose();
        });
    }

    // Mac ProfileDetailCard: text over 120 characters folds to 4 lines until 「続きを読む」; 120 characters and fewer stay whole.
    [Fact]
    public void ProfileTextOverOneHundredTwentyCharactersFoldsUntilReadOn()
    {
        RunSta(() =>
        {
            var bots = $$"""{"bots":[{"id":"bot-bell","name":"ベル","displayName":"ベル 開発","position":"開発","role":"{{new string('あ', 121)}}","personality":"{{new string('い', 120)}}"}]}""";
            using var workspace = Stubbed((_, _) => null, () => bots);
            Await(workspace.ConnectAsync("http://localhost", listen: false)); var view = new ProfileView { Workspace = workspace };
            Await(workspace.SelectAsync(workspace.Entries.Single(entry => !entry.Target.IsRoom)));
            var role = Named<TextBox>(view, "担当する仕事"); Assert.Equal(4, role.MaxLines); Assert.Equal(int.MaxValue, Named<TextBox>(view, "性格・考え方").MaxLines);
            Assert.Single(Buttons(view), button => System.Windows.Automation.AutomationProperties.GetName(button) == "続きを読む");
            Tap(view, "続きを読む"); Assert.Equal(int.MaxValue, role.MaxLines); Assert.DoesNotContain(Buttons(view), button => System.Windows.Automation.AutomationProperties.GetName(button) == "続きを読む");
            // The position is in the hero, on its own line under the name; the sections no longer carry it.
            Assert.Contains(Texts(view), text => text.Text == "ベル"); Assert.Contains(Texts(view), text => text.Text == "開発"); Assert.DoesNotContain(Texts(view), text => text.Text == "役職");
        });
    }

    [Fact]
    public void RoomNameIsRequiredAndAFailureOpensTheMacAlert()
    {
        RunSta(() =>
        {
            var writes = 0;
            using var workspace = Stubbed((request, _) => { if (request.Method != HttpMethod.Get) { writes++; throw new HttpRequestException("切れました。"); } return null; }, () => TwoBots);
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var editor = new RoomEditorView(workspace, null); Await(editor.InitializeAsync());
            Await(editor.SaveAsync());
            Assert.True(editor.AlertOpen); var texts = Texts(editor).Select(text => text.Text).ToArray(); Assert.Contains("操作を完了できませんでした", texts); Assert.Contains("ルーム名を入力してください。", texts);
            Assert.Equal(0, writes); Assert.True(editor.DismissPopup()); Assert.False(editor.AlertOpen);
            Named<TextBox>(editor, "ルーム名").Text = "新しい部屋"; Await(editor.SaveAsync());
            Assert.Equal(1, writes); Assert.True(editor.AlertOpen); Assert.Contains(Texts(editor), text => text.Text.StartsWith("接続が切れ、保存結果を確認できませんでした。やり直す前にルーム一覧を確認してください。\n"));
            Assert.Equal("キャンセル", editor.CloseLabel); Assert.True(editor.CanSave); editor.Dispose();
        });
    }

    // ---- the crop sheet ----
    [Fact]
    public void CropUseKeepsTheSourceAndCropOnlyWhenAsked()
    {
        RunSta(() =>
        {
            var image = BitmapSource.Create(40, 20, 96, 96, PixelFormats.Bgra32, null, new byte[40 * 20 * 4], 40 * 4); image.Freeze();
            var plain = new AvatarCropView(image).TryUse(); Assert.StartsWith("data:image/jpeg;base64,", plain!.DataUrl); Assert.Null(plain.Selection);
            var view = new AvatarCropView(image, AvatarVariant.Large, new AvatarCropRect(0, 0, 0.5, 1), wantsSelection: true); view.ZoomSlider.Value = 2;
            var kept = view.TryUse()!.Selection!; Assert.StartsWith("data:image/jpeg;base64,", kept.Render); Assert.StartsWith("data:image/jpeg;base64,", kept.Source); Assert.True(kept.Crop.Width <= 1 && kept.Crop.Width > 0);
            Assert.Equal("", view.ErrorText);
        });
    }

    // ---- helpers ----
    private static BellApi CatalogApi() => new(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(StubHandler.Json(JsonSerializer.Serialize(Catalog, BellApi.Json)))));
    // A workspace whose server answers the list routes, the bot profile and the model catalog; extra answers the test wants come first (null = not handled).
    private static Workspace Stubbed(Func<HttpRequestMessage, CancellationToken, HttpResponseMessage?> custom, Func<string> bots) => new(origin => new BellApi(origin, new StubHandler((request, token) =>
    {
        try
        {
            if (custom(request, token) is { } answer) return Task.FromResult(answer);
            return Task.FromResult(StubHandler.Json(request.RequestUri!.AbsolutePath switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => bots(), "/api/owner" => ApiTests.Owner, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms,
                "/api/models" => JsonSerializer.Serialize(Catalog, BellApi.Json), "/api/bots/bot-bell" => BellProfile, _ => ApiTests.Page
            }));
        }
        catch (Exception error) { return Task.FromException<HttpResponseMessage>(error); }
    })));
    private static IEnumerable<TextBlock> Texts(DependencyObject root) => Descendants<TextBlock>(root);
    private static IEnumerable<Button> Buttons(DependencyObject root) => Descendants<Button>(root);
    private static T Named<T>(DependencyObject root, string name) where T : DependencyObject => Descendants<T>(root).Single(item => System.Windows.Automation.AutomationProperties.GetName(item) == name);
    private static IEnumerable<T> Descendants<T>(DependencyObject root) where T : DependencyObject { if (root is T found) yield return found; foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()) foreach (var item in Descendants<T>(child)) yield return item; }
    private static void Pump() { var frame = new DispatcherFrame(); Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => frame.Continue = false)); Dispatcher.PushFrame(frame); }
    private static void Await(Task task) { var until = DateTime.UtcNow.AddSeconds(5); while (!task.IsCompleted) { if (DateTime.UtcNow > until) throw new TimeoutException(); Pump(); Thread.Sleep(1); } task.GetAwaiter().GetResult(); }
    private static void RunSta(Action action)
    {
        Exception? failure = null; var thread = new Thread(() => { try { SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher)); action(); } catch (Exception error) { failure = error; } finally { Dispatcher.CurrentDispatcher.InvokeShutdown(); } });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join(); if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
    }
}
