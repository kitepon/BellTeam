using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class RateLimitFallbackTests
{
    [Fact]
    public void AnUnspecifiedHomeOverlapsEveryEffortForTheSameModel()
    {
        FallbackPattern Pattern(string? effort) => new([new("claude", "sonnet", effort)]);
        Assert.Null(RateLimitFallback.OverlappingHomes([Pattern("medium"), Pattern("high")]));
        Assert.Equal((1, 2), RateLimitFallback.OverlappingHomes([Pattern("medium"), Pattern(null)]));
        Assert.Equal((1, 2), RateLimitFallback.OverlappingHomes([Pattern("medium"), Pattern("medium")]));
    }

    [Fact]
    public void MatchingTheStoredDraftIncludesPatternOrderStepOrderAndEffort()
    {
        FallbackStep home = new("claude", "sonnet");
        FallbackStep target = new("codex", "gpt", "high");
        FallbackPattern[] draft = [new([home, target]), new([target])];

        Assert.True(RateLimitFallback.SamePatterns(draft, [new([home, target]), new([target])]));
        Assert.False(RateLimitFallback.SamePatterns(draft, [draft[1], draft[0]]));
        Assert.False(RateLimitFallback.SamePatterns(draft, [new([target, home]), draft[1]]));
        Assert.False(RateLimitFallback.SamePatterns(draft, [new([home, target with { ReasoningEffort = null }]), draft[1]]));
    }

    [Theory]
    [InlineData("conflict", false)]
    [InlineData("conflict", true)]
    [InlineData("lost-before-commit", true)]
    [InlineData("lost-after-commit", false)]
    public Task SaveRecoveryReadsBeforeOfferingAnotherWrite(string firstSave, bool keepDraft) => Ui.Run(async () =>
    {
        var backend = new Backend(firstSave);
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, backend));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var window = new SettingsWindow(workspace, compactHidden: []) { Width = 420, Height = 830 };
        window.Show();
        try
        {
            await window.SelectAsync(SettingsPage.Fallback);
            Layout();
            Click(LinuxStrings.Fallback_Delete);
            Assert.True(window.GoBack());
            await window.SelectAsync(SettingsPage.Fallback);
            Layout();
            Assert.True(Button(LinuxStrings.Fallback_Save).IsEffectivelyVisible);

            Click(LinuxStrings.Fallback_Save);
            Assert.Equal(1, backend.Patches);
            Assert.Equal(2, backend.Reads);
            Assert.Equal(Backend.InitialRevision, backend.LastPatch!.Value.GetProperty("expectedRevision").GetString());
            AssertDraftInLastPatch();
            Assert.True(Contains("Grok"));

            if (firstSave == "lost-after-commit")
            {
                Assert.True(Contains(LinuxStrings.Fallback_Saved));
                Assert.False(Button(LinuxStrings.Fallback_Save).IsEnabled);
                Assert.False(Contains(LinuxStrings.Fallback_Latest));
                return;
            }

            Assert.True(Contains(LinuxStrings.Fallback_Draft));
            Assert.True(Contains(LinuxStrings.Fallback_Latest));
            Assert.True(Contains(firstSave == "conflict" ? "GPT" : "sonnet"));
            Assert.DoesNotContain(Buttons(), button => Equals(button.Content, LinuxStrings.Fallback_Save) && button.IsEffectivelyEnabled);

            if (keepDraft)
            {
                Click(LinuxStrings.Fallback_SaveDraft);
                Assert.True(Contains(LinuxStrings.Fallback_Saved));
                Assert.Equal(2, backend.Patches);
                Assert.Equal(firstSave == "conflict" ? Backend.CurrentRevision : Backend.InitialRevision,
                    backend.LastPatch.Value.GetProperty("expectedRevision").GetString());
                AssertDraftInLastPatch();
            }
            else
            {
                Click(LinuxStrings.Fallback_UseLatest);
                Assert.True(Contains("GPT"));
                Assert.False(Contains("Grok"));
                Assert.Equal(1, backend.Patches);
                Assert.False(Button(LinuxStrings.Fallback_Save).IsEnabled);
            }
        }
        finally { window.Close(); }

        IEnumerable<Button> Buttons() => window.GetVisualDescendants().OfType<Button>();
        Button Button(string label) => Buttons().First(button => Equals(button.Content, label));
        void Click(string label)
        {
            var button = Button(label);
            Assert.True(button.IsEffectivelyEnabled);
            button.RaiseEvent(new RoutedEventArgs(Avalonia.Controls.Button.ClickEvent));
            Layout();
        }
        void Layout()
        {
            Dispatcher.UIThread.RunJobs();
            window.UpdateLayout();
        }
        bool Contains(string label) => window.GetVisualDescendants().OfType<TextBlock>().Any(text => text.Text?.Contains(label, StringComparison.Ordinal) == true);
        void AssertDraftInLastPatch()
        {
            var draft = Assert.Single(backend.LastPatch!.Value.GetProperty("patterns").EnumerateArray());
            var steps = draft.GetProperty("steps");
            Assert.Equal("grok", steps[0].GetProperty("harness").GetString());
            Assert.Equal("codex", steps[1].GetProperty("harness").GetString());
        }
    });

    [Fact]
    public Task AGeminiWebHomeIsShownByNameAndCannotBeMovedIntoATarget() => Ui.Run(async () =>
    {
        var backend = new Backend { Record = new(Backend.InitialRevision, [new([new("gemini-web", "4-carbon"), new("claude", "opus")])]) };
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, backend));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var window = new SettingsWindow(workspace, compactHidden: []) { Width = 420, Height = 830 };
        window.Show();
        try
        {
            await window.SelectAsync(SettingsPage.Fallback);
            Layout();
            Assert.Contains(window.GetVisualDescendants().OfType<TextBlock>(), text => text.Text?.Contains("Gemini Web · ", StringComparison.Ordinal) == true);
            Buttons(LinuxStrings.Fallback_Edit).Single().RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Layout();
            var harnesses = window.GetVisualDescendants().OfType<ComboBox>()
                .Select(combo => ((IEnumerable<FormOption>)combo.ItemsSource!).Select(option => option.Id).ToArray())
                .Where(ids => ids.Contains("antigravity")).ToArray();
            Assert.Equal(2, harnesses.Length);
            Assert.Contains("gemini-web", harnesses[0]);
            Assert.DoesNotContain("gemini-web", harnesses[1]);
            Assert.All(harnesses, ids => Assert.Contains("opencode", ids));
            // One pair moves the pattern (only one, so disabled), one pair each step (blocked by the web home).
            var moves = Buttons(LinuxStrings.Fallback_Up).Concat(Buttons(LinuxStrings.Fallback_Down)).ToArray();
            Assert.Equal(6, moves.Length);
            Assert.DoesNotContain(moves, button => button.IsEffectivelyEnabled);
        }
        finally { window.Close(); }

        Button[] Buttons(string label) => window.GetVisualDescendants().OfType<Button>().Where(button => Equals(button.Content, label)).ToArray();
        void Layout()
        {
            Dispatcher.UIThread.RunJobs();
            window.UpdateLayout();
        }
    });

    [Fact]
    public async Task FirstSaveSendsAnExplicitNullRevisionAndOmitsUnspecifiedEffort()
    {
        var backend = new Backend();
        using var api = new BellApi(new Uri("http://localhost:1/"), backend);
        var initial = new FallbackRecord(null, []);
        await Assert.ThrowsAsync<BellApiException>(() => RateLimitFallback.SaveAsync(api, initial,
            [new([new("claude", "sonnet"), new("codex", "gpt", "high")])], CancellationToken.None));
        var patch = backend.LastPatch!.Value;
        Assert.Equal(JsonValueKind.Null, patch.GetProperty("expectedRevision").ValueKind);
        var steps = patch.GetProperty("patterns")[0].GetProperty("steps");
        Assert.False(steps[0].TryGetProperty("reasoningEffort", out _));
        Assert.Equal("high", steps[1].GetProperty("reasoningEffort").GetString());
    }

    private sealed class Backend(string firstSave = "conflict") : HttpMessageHandler
    {
        internal const string InitialRevision = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        internal const string CurrentRevision = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        internal int Patches { get; private set; }
        internal int Reads { get; private set; }
        private FallbackRecord record = new(InitialRevision,
            [new([new("claude", "sonnet")]), new([new("grok", "grok-4"), new("codex", "gpt", "high")])]);
        internal JsonElement? LastPatch { get; private set; }
        internal FallbackRecord Record { init => record = value; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/api/settings/rateLimitFallback")
            {
                if (request.Method == HttpMethod.Patch)
                {
                    LastPatch = JsonSerializer.Deserialize<JsonElement>(request.Content!.ReadAsStringAsync(token).GetAwaiter().GetResult());
                    var patterns = LastPatch.Value.GetProperty("patterns").Deserialize<FallbackPattern[]>(BellApi.Json)!;
                    if (++Patches == 1)
                    {
                        if (firstSave == "conflict")
                        {
                            record = new(CurrentRevision, [new([new("codex", "gpt")])]);
                            return Reply(new { error = "RATE_LIMIT_FALLBACK_REVISION_CONFLICT" }, HttpStatusCode.Conflict);
                        }
                        if (firstSave == "lost-after-commit") record = new(CurrentRevision, patterns);
                        throw new HttpRequestException("The response was lost.");
                    }
                    record = new("cccccccc-cccc-4ccc-8ccc-cccccccccccc", patterns);
                }
                else Reads++;
                return Reply(new FallbackResponse(record));
            }

            return path switch
            {
                "/api/session" => Reply(new { authenticated = true, authMode = "local" }),
                "/api/setup" => Reply(new { phase = "ready", harnesses = Array.Empty<string>(), complete = true }),
                "/api/bots" => Reply(new { bots = Array.Empty<string>() }),
                "/api/rooms" => Reply(new { rooms = Array.Empty<string>() }),
                "/api/queue" => Reply(new { items = Array.Empty<string>() }),
                "/api/models" => Reply(new { models = new Dictionary<string, HarnessModels>
                {
                    ["codex"] = new() { Models = [new() { Id = "gpt", DisplayName = "GPT", Efforts = ["high"] }], Efforts = ["high"] }
                } }),
                _ => Reply(new { }, HttpStatusCode.NotFound)
            };
        }

        private static Task<HttpResponseMessage> Reply(object body, HttpStatusCode status = HttpStatusCode.OK)
            => Task.FromResult(new HttpResponseMessage(status) { Content = JsonContent.Create(body, options: BellApi.Json) });
    }
}
