using System.Net;
using System.Text;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.LogicalTree;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class GoalViewsTests
{
    [Fact]
    public Task BackgroundReadKeepsTheCardAndTheClearQuestionAndOnlyRewritesTheTime() => Ui.Run(async () =>
    {
        using var server = new GoalServer();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var page = new GoalsPage(workspace, new Host());
        await page.InitializeAsync();
        Dispatcher.UIThread.RunJobs();
        var clear = ButtonWith(page, LinuxStrings.GoalViews_Build_5);
        var add = page.GetLogicalDescendants().OfType<Button>().Single(button => Equals(ToolTip.GetTip(button), LinuxStrings.GoalViews_Render_2));
        Click(clear);
        var observed = ObservedLine(page);

        server.Gate = new TaskCompletionSource();
        var reading = page.Model.LoadListAsync();
        Dispatcher.UIThread.RunJobs();
        Assert.True(page.Model.Loading);
        Assert.True(clear.IsEnabled && add.IsEnabled);
        server.Gate.SetResult();
        await reading;
        Dispatcher.UIThread.RunJobs();

        Assert.Same(clear, ButtonWith(page, LinuxStrings.Confirm_GoalClear));
        Assert.NotEqual(observed, ObservedLine(page));
    });

    [Fact]
    public Task APressDuringABackgroundReadIsSentOnceAfterTheRead() => Ui.Run(async () =>
    {
        using var server = new GoalServer();
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var page = new GoalsPage(workspace, new Host());
        await page.InitializeAsync();
        Dispatcher.UIThread.RunJobs();

        server.Gate = new TaskCompletionSource();
        var reading = page.Model.LoadListAsync();
        Click(ButtonWith(page, LinuxStrings.GoalViews_Build_4));
        Assert.Equal(0, server.Writes);
        server.Gate.SetResult();
        await reading;
        for (var attempt = 0; attempt < 50 && server.Writes == 0; attempt++) { await Task.Delay(10); Dispatcher.UIThread.RunJobs(); }

        Assert.Equal(1, server.Writes);
        Assert.Null(page.Model.ErrorText);
    });

    private static Button ButtonWith(Control root, string text) =>
        root.GetLogicalDescendants().OfType<Button>().Single(button => Equals(button.Content, text));
    private static void Click(Button button) => button.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
    private static string ObservedLine(Control root) =>
        root.GetLogicalDescendants().OfType<TextBlock>().Single(line => line.Tag is "b1").Text!;

    private sealed class Host : ISheetHost
    {
        public void OpenSheet(string title, Control content) { }
        public void CloseSheet() { }
    }

    private sealed class GoalServer : HttpMessageHandler
    {
        private readonly HttpMessageInvoker fallback = new(new FakeServer());
        private int reads;
        public TaskCompletionSource? Gate { get; set; }
        public int Writes { get; private set; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path == "/api/goals")
            {
                if (Gate is { } gate) await gate.Task;
                // Each read observes at a new minute, as the server does.
                var at = $"2027-01-02T05:{++reads:00}:00.000Z";
                return Json($$"""{"goals":[{{Paused("b1", at)}},{{Unset("b2", at)}}]}""");
            }
            if (path == "/api/bots/b1/goal")
            {
                Writes++;
                return Json($$"""{"outcome":"confirmed","snapshot":{{Paused("b1", "2027-01-02T05:59:00.000Z")}}}""");
            }
            return await fallback.SendAsync(request, token);
        }

        private static string Paused(string bot, string at) => Snapshot(bot, at, "false", "true",
            """{"kind":"opencode-machine","native":{"objective":"o","status":"paused","rounds":1,"maxRounds":50}}""");
        private static string Unset(string bot, string at) => Snapshot(bot, at, "true", "false", "null");
        private static string Snapshot(string bot, string at, string create, string held, string goal) => """
            {"botId":"BOT","availability":"available","capabilities":{"inspect":true,"create":CREATE,"edit":false,"pause":false,"resume":HELD,"clear":HELD},
             "fieldCapabilities":{"create":{"objective":CREATE,"tokenBudget":false,"combined":false},"edit":{"objective":false,"tokenBudget":false,"combined":false}},
             "binding":{"sessionId":"s","launchId":"l","threadId":"t"},"goal":GOAL,"observedAt":"AT"}
            """.Replace("BOT", bot).Replace("CREATE", create).Replace("HELD", held).Replace("GOAL", goal).Replace("AT", at);
        private static HttpResponseMessage Json(string body) => new(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
    }
}
