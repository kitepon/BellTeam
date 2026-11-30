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
    public Task AConflictKeepsTheDraftUntilTheUserReloadsAndNeverResendsIt() => Ui.Run(async () =>
    {
        var backend = new Backend();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, backend));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var window = new SettingsWindow(workspace, compactHidden: []) { Width = 420, Height = 830 };
        window.Show();
        await window.SelectAsync(SettingsPage.Fallback);

        void Layout()
        {
            Dispatcher.UIThread.RunJobs();
            window.UpdateLayout();
        }
        Layout();

        Button FindButton(string label) => window.GetVisualDescendants().OfType<Button>().Single(button => Equals(button.Content, label));
        void Click(string label)
        {
            FindButton(label).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Layout();
        }
        bool Contains(string label) => window.GetVisualDescendants().OfType<TextBlock>().Any(text => text.Text?.Contains(label, StringComparison.Ordinal) == true);

        Click(LinuxStrings.Fallback_Delete);
        Assert.True(window.GoBack());
        await window.SelectAsync(SettingsPage.Fallback);
        Layout();
        Assert.True(FindButton(LinuxStrings.Fallback_Save).IsEffectivelyVisible);
        Click(LinuxStrings.Fallback_Save);
        Assert.True(Contains(LinuxStrings.Fallback_Conflict));
        Assert.True(Contains(LinuxStrings.Fallback_Empty));
        Assert.False(FindButton(LinuxStrings.Fallback_Save).IsEnabled);
        Assert.Equal(1, backend.Patches);
        Assert.Equal(Backend.InitialRevision, backend.LastPatch!.Value.GetProperty("expectedRevision").GetString());
        Assert.Empty(backend.LastPatch.Value.GetProperty("patterns").EnumerateArray());

        Click(LinuxStrings.Fallback_ReloadDiscard);
        Assert.False(Contains(LinuxStrings.Fallback_Conflict));
        Assert.True(Contains("GPT"));
        Assert.Equal(1, backend.Patches);

        Click(LinuxStrings.Fallback_Delete);
        Click(LinuxStrings.Fallback_Save);
        Assert.True(Contains(LinuxStrings.Fallback_Saved));
        Assert.Equal(2, backend.Patches);
        Assert.Equal(Backend.CurrentRevision, backend.LastPatch.Value.GetProperty("expectedRevision").GetString());
        window.Close();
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

    private sealed class Backend : HttpMessageHandler
    {
        internal const string InitialRevision = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        internal const string CurrentRevision = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
        internal int Patches { get; private set; }
        internal JsonElement? LastPatch { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/api/settings/rateLimitFallback")
            {
                if (request.Method == HttpMethod.Patch)
                {
                    LastPatch = JsonSerializer.Deserialize<JsonElement>(request.Content!.ReadAsStringAsync(token).GetAwaiter().GetResult());
                    if (++Patches == 1)
                        return Reply(new { error = "RATE_LIMIT_FALLBACK_REVISION_CONFLICT" }, HttpStatusCode.Conflict);
                }
                FallbackPattern[] patterns = Patches switch
                {
                    0 => [new([new("claude", "sonnet")])],
                    1 => [new([new("codex", "gpt")])],
                    _ => []
                };
                return Reply(new FallbackResponse(new(Patches == 0 ? InitialRevision : CurrentRevision, patterns)));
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
