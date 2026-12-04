using System.Net;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.LogicalTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class ClaudeLimitResetWindowTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public Task ShowsReceiptForTheConfirmedSlot(bool legacy) => Ui.Run(async () =>
    {
        using var server = new ResetServer(legacy);
        using var client = new BellApi(new Uri("http://localhost"), server);
        var slot = new AccountSlot { Slot = "2nd", Limits = [new("all", null, null, null) { LimitId = "seen" }] };
        var window = new ClaudeLimitResetWindow(new HarnessAccountsApi(client), slot, slot.ObserveLimits(), default);
        var save = window.GetLogicalDescendants().OfType<Button>().Single(button => Equals(button.Content, LinuxStrings.ClaudeLimitReset_Action));
        save.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        for (var attempt = 0; attempt < 100 && window.Available is null; attempt++) await Task.Delay(10);

        Assert.Equal((bool?)!legacy, window.Available);
        Assert.False(save.IsEnabled);
        Assert.Contains(window.GetLogicalDescendants().OfType<TextBlock>(),
            line => line.Text == (legacy ? LinuxStrings.ClaudeLimitReset_Unavailable : LinuxStrings.ClaudeLimitReset_NoChange));
        if (!legacy)
            Assert.Contains(window.GetLogicalDescendants().OfType<TextBlock>(), line => line.Text == AccountText.LimitText("sonnet", null, DateTimeOffset.Now));
        Assert.Equal(1, server.Requests);
    });

    [Fact]
    public Task AntigravityPostsItsOwnHarnessPath() => Ui.Run(async () =>
    {
        using var server = new ResetServer(false, "/api/accounts/antigravity/1st/limits/reset");
        using var client = new BellApi(new Uri("http://localhost"), server);
        var slot = new AccountSlot { Slot = "1st", Limits = [new("all", null, null, null) { LimitId = "seen" }] };
        var window = new ClaudeLimitResetWindow(new HarnessAccountsApi(client), slot, slot.ObserveLimits(), default, "antigravity");
        Assert.Equal(LinuxStrings.AntigravityLimitReset_Title, window.Title);
        var save = window.GetLogicalDescendants().OfType<Button>().Single(button => Equals(button.Content, LinuxStrings.ClaudeLimitReset_Action));
        save.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        for (var attempt = 0; attempt < 100 && window.Available is null; attempt++) await Task.Delay(10);

        Assert.True(window.Available);
        Assert.Equal(1, server.Requests);
    });

    private sealed class ResetServer(bool legacy, string path = "/api/accounts/claude/2nd/limits/reset") : HttpMessageHandler
    {
        public int Requests { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            Requests++;
            Assert.Equal(HttpMethod.Post, request.Method);
            Assert.Equal(path, request.RequestUri?.AbsolutePath);
            Assert.Equal("""{"observedLimits":[{"scope":"all","limitId":"seen"}]}""", await request.Content!.ReadAsStringAsync(token));
            return new HttpResponseMessage(legacy ? HttpStatusCode.NotFound : HttpStatusCode.OK)
            {
                Content = new StringContent(legacy ? """{"error":"NOT_FOUND"}""" :
                    """{"slot":"2nd","clearedScopes":[],"limits":[{"scope":"sonnet","limitId":"later"}]}""", System.Text.Encoding.UTF8, "application/json")
            };
        }
    }
}
