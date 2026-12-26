using System.Net;
using System.Text;
using System.Text.Json;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

// The machine seat's question card (conversation machine-stream.md), over an in-memory server that records what was posted.
public sealed class MachineCardTests
{
    private sealed class Server(string harness = "claude") : HttpMessageHandler
    {
        public readonly List<string> Sent = [];
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var path = request.RequestUri!.PathAndQuery;
            if (request.Method != HttpMethod.Get) Sent.Add(request.Method + " " + path + " " + (request.Content is null ? "" : await request.Content.ReadAsStringAsync(cancellationToken)));
            var body = path switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots?avatar=omit&profile=omit" => $$"""{"bots":[{"id":"b1","name":"ベル","displayName":"ベル","online":true,"harness":"{{harness}}"}]}""",
                "/api/bots/b1/messages?limit=10" or "/api/bots/b1/messages?limit=1000" => """{"items":[{"id":"me-1-0","kind":"machine_event","direction":"incoming","at":"2026-11-20T11:00:00Z","message":"Finished","machine_event":{"view":"words","display":"show","text":"Finished","bubble":true}}],"has_more":false}""",
                "/api/rooms?avatar=omit" => """{"rooms":[]}""",
                "/api/queue" => """{"items":[]}""",
                "/api/owner?avatar=omit" => """{"owner":{"name":"利用者"}}""",
                var p when p.EndsWith("/answer") => """{"request":{"id":"r1","status":"answered"}}""",
                var p when p.Contains("/machine-events/") => """{"seq":3,"line":"RAWLINE"}""",
                _ => null
            };
            return body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
        }
    }

    private static TimelineMessage Row(string status, bool multi, string extra = "") => JsonSerializer.Deserialize<TimelineMessage>("""
        {"id":"me-3-0","kind":"machine_event","direction":"incoming","at":"2026-11-20T11:00:00Z","message":"q","machine_event":{"view":"question","display":"show","title":"q","text":"","request":{"request_id":"r1","status":"@STATUS@",
        "questions":[{"header":"Area","question":"どれにしますか。","multiSelect":@MULTI@,"allowOther":true,"options":[{"index":1,"label":"画面","description":"見た目"},{"index":2,"label":"通信"}]}]@EXTRA@}}}
        """.Replace("@STATUS@", status).Replace("@MULTI@", multi ? "true" : "false").Replace("@EXTRA@", extra), BellApi.Json)!;

    private static Button Find(Control root, string name) => root.GetVisualDescendants().OfType<Button>().First(button => AutomationProperties.GetName(button) == name);
    private static async Task<(MachineRequestCard Card, Server Server, LinuxWorkspace Workspace)> OpenAsync(TimelineMessage row)
    {
        var server = new Server(); var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var card = new MachineRequestCard(workspace, "ベル"); card.Update(row.MachineEvent!, "ベル");
        return (card, server, workspace);
    }

    [Fact]
    public void TheEntryReadsIntoQuestionsOptionsAndAnswers()
    {
        var request = Row("answered", false, ",\"answers\":[{\"indexes\":[2],\"other\":null}]").MachineEvent!.Request!;
        Assert.Equal("answered", request.Status);
        Assert.Equal(["画面", "通信"], request.Questions![0].Options.Select(option => option.Label));
        Assert.Equal("通信", request.AnswerLine(0));
    }

    [Fact]
    public Task OneChoiceOfASingleQuestionAnswersAtOnce() => Ui.Run(async () =>
    {
        var (card, server, workspace) = await OpenAsync(Row("pending", false)); using var _ = workspace;
        Find(card, "通信").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        await Task.Delay(300);
        Assert.Equal(["POST /api/seat-requests/r1/answer {\"answers\":[{\"indexes\":[2],\"other\":null}]}"], server.Sent);
    });

    [Fact]
    public Task MultiSelectPicksFirstAndSendsTheChosenOptionsAndTheFreeText() => Ui.Run(async () =>
    {
        var (card, server, workspace) = await OpenAsync(Row("pending", true)); using var _ = workspace;
        var send = Find(card, "送る");
        Assert.False(send.IsEnabled);
        Find(card, "通信").RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Find(card, "画面").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        card.GetVisualDescendants().OfType<TextBox>().First(box => !box.IsReadOnly).Text = "他にも";
        Assert.True(send.IsEnabled);
        send.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        await Task.Delay(300);
        var sent = Assert.Single(server.Sent); Assert.StartsWith("POST /api/seat-requests/r1/answer ", sent);
        var answer = JsonDocument.Parse(sent[(sent.IndexOf('{'))..]).RootElement.GetProperty("answers")[0];
        Assert.Equal([1, 2], answer.GetProperty("indexes").EnumerateArray().Select(n => n.GetInt32()));
        Assert.Equal("他にも", answer.GetProperty("other").GetString());
    });

    [Fact]
    public Task AnExpiredRequestOffersNoChoice() => Ui.Run(async () =>
    {
        var (card, _, workspace) = await OpenAsync(Row("expired", false)); using var _ = workspace;
        Assert.Empty(card.GetVisualDescendants().OfType<Button>());
    });

    // Fold rows (machine-stream.md "Fold view"): Core folds the list, MachineEntry draws each head as one collapsed line.
    private static TimelineMessage Fold(string id, string view, string display, string tool = "", string text = "全文", bool truncated = false) => JsonSerializer.Deserialize<TimelineMessage>(JsonSerializer.Serialize(new Dictionary<string, object?>
    {
        ["id"] = id, ["kind"] = "machine_event", ["direction"] = "incoming", ["at"] = "2026-11-20T11:00:00Z", ["message"] = view + " " + id, ["sender"] = new { id = "b1", title = "ベル" },
        ["machine_event"] = new Dictionary<string, object?> { ["seq"] = 3, ["view"] = view, ["display"] = display, ["fold_group"] = view, ["title"] = view, ["text"] = text, ["truncated"] = truncated, ["tool"] = tool.Length == 0 ? null : new { id = tool, name = "Bash", summary = "ls" } }
    }), BellApi.Json)!;

    private static TimelineMessage Tool(string id, string view, string tool, int count, string message)
    {
        var row = Fold(id, view, "fold", tool);
        return row with { Message = message, MachineEvent = row.MachineEvent! with { FoldGroup = "tools", FoldCount = count } };
    }

    [Fact]
    public Task FoldedRowsAreOneOpenableLineAndNothingLeavesItsPlaceInTime() => Ui.Run(async () =>
    {
        var server = new Server(); using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        // A shown tool_use (an older body) stays its own line and its result is not pulled up under it.
        var old = Timeline.VisibleMachine([Fold("u", "tool_use", "show", "t1"), Fold("w", "words", "show"), Fold("r", "tool_result", "fold", "t1"), Fold("h1", "hook", "fold"), Fold("h2", "hook", "fold"), Fold("h3", "hook", "fold", truncated: true)]);
        Assert.Equal(["u", "w", "r", "h1"], old.Select(row => row.Id));
        var use = new MachineEntry(workspace); use.Update(old[0]);
        Assert.Contains(use.GetVisualDescendants().OfType<TextBlock>(), text => text.Text == "Bash: ls");

        // A run of one group is one closed line; opened it lists its members, each a closed line that opens to its text.
        var hooks = new MachineEntry(workspace); hooks.Update(old[3]);
        Find(hooks, "hook ×3").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Assert.Empty(hooks.GetVisualDescendants().OfType<TextBox>());
        Find(hooks, "hook h3").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Assert.Equal("全文", Assert.Single(hooks.GetVisualDescendants().OfType<TextBox>()).Text);
        Find(hooks, "全文を読み込む").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));   // the cut member offers the stored line
        await Task.Delay(300);
        Assert.Contains(hooks.GetVisualDescendants().OfType<TextBox>(), box => box.Text == "RAWLINE");
        Find(hooks, "hook ×3").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Assert.Empty(hooks.GetVisualDescendants().OfType<TextBox>());
    });

    [Fact]
    public Task AToolRunIsOneLineWithTheSumOfFoldCountAndOpensToItsMembersInOrder() => Ui.Run(async () =>
    {
        var server = new Server(); using var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        TimelineMessage[] run = [Tool("u1", "tool_use", "t1", 1, "Bash"), Tool("h", "hook", "", 0, "hook_started: PreToolUse"), Tool("r1", "tool_result", "t1", 0, "tool_result: ok"), Tool("u2", "tool_use", "t2", 1, "Read"), Tool("r2", "tool_result", "t2", 0, "tool_result: ok")];
        var two = Timeline.VisibleMachine(run);
        Assert.Equal(["u1"], two.Select(row => row.Id));
        Assert.Equal(["h", "r1", "u2", "r2"], two[0].MachineEvent!.Folded.Select(row => row.Id));   // the order of time, nothing pulled under its tool_use
        var line = new MachineEntry(workspace); line.Update(two[0]);
        Find(line, "tools ×2").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Assert.Equal(["Bash", "hook_started: PreToolUse", "tool_result: ok", "Read", "tool_result: ok"], line.GetVisualDescendants().OfType<Button>().Select(button => AutomationProperties.GetName(button)).Skip(1));
        Find(line, "Read").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Assert.Equal("ls", Assert.Single(line.GetVisualDescendants().OfType<TextBox>()).Text);   // a tool_use opens to its summary

        // One call: the line is the tool's name; a run cut off from its tool_use counts 0 and says how many members it has.
        Assert.Equal("Bash", Timeline.FoldLabel(Timeline.VisibleMachine(run.Take(3))[0].MachineEvent!.Folded.Prepend(run[0]).ToArray()));
        Assert.Equal("tools ×2", Timeline.FoldLabel([run[1], run[2]]));
    });

    [Theory]
    [InlineData("claude")]
    [InlineData("codex")]
    [InlineData("cursor")]
    [InlineData("grok")]
    [InlineData("antigravity")]
    public Task MachineWordsUseTheSameConversationViewForEveryHarness(string harness) => Ui.Run(async () =>
    {
        using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server(harness)));
        await workspace.ConnectAsync("http://localhost:1/", listen: false);
        var entry = Assert.Single(workspace.Entries);
        Assert.Equal(harness, entry.Bot!.Harness);
        await workspace.SelectAsync(entry);
        var item = Assert.Single(workspace.Messages);
        Assert.Equal("Finished", item.Message.MachineEvent!.Text);
        var card = new MessageCard(item, workspace);
        var window = new Window { Content = card }; window.Show();
        Assert.Single(card.GetVisualDescendants().OfType<MarkdownView>(), view => view.Source == "Finished");
        window.Close();
    });
}
