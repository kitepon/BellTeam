using Avalonia.Controls;
using Avalonia.VisualTree;
using BellTeam.Core;
using Kitepon.ApprovalBox.Client;

namespace BellTeam.Linux;

// A secret card (input_mode "secret", api.md v0.56): masked field + 答える / 入力を断る, no options; the text goes to the source once and the field is empty afterwards.
public sealed class ApprovalsSecretTests
{
    private sealed class Device : IApprovalSource
    {
        public IReadOnlyList<ViewDecision> Decisions { get; } = [new ViewDecision { Id = "S-1", Title = "トークンを入れてください", Context = "背景", Status = "pending", Version = 4, Options = [], CreatedAt = DateTimeOffset.UtcNow.ToString("O"), Origin = new ApprovalOrigin { Kind = "external", Client = "claude-code" } }];
        public ClientState State => new(ClientStatus.Live);
        public event Action? Changed { add { } remove { } }
        public readonly List<(string? Secret, long Version)> Secrets = [];
        public bool IsSecret(string decisionId) => true;
        public Task<AnswerResult> AnswerSecretAsync(string decisionId, string? secret, long version) { Secrets.Add((secret, version)); return Task.FromResult<AnswerResult>(new AnswerResult.Refused("failed:500")); }
        public Task<AnswerResult> AnswerAsync(string decisionId, string? optionId, string? text, long version) => throw new InvalidOperationException("a secret card is never answered with an option");
        public Task<AnswerResult> HoldAsync(string decisionId, bool held) => Task.FromResult<AnswerResult>(new AnswerResult.Accepted(null));
        public void Refresh() { }
        public Task<byte[]?> AttachmentAsync(string decisionId, string attachmentId) => Task.FromResult<byte[]?>(null);
    }

    private static async Task Run(Func<ApprovalsWindow, Device, Task> body)
    {
        var server = new ApprovalsFixture("main");
        var workspace = new LinuxWorkspace(origin => new BellApi(origin, server));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var device = new Device(); var hub = new ApprovalsHub(workspace, device); hub.ReadLinks();
        var window = new ApprovalsWindow(hub, workspace, (_, _) => { }, (_, _) => { }); window.Show();
        for (var wait = 0; wait < 100 && !window.Settled; wait++) await Task.Delay(20);
        try { window.Pick("S-1"); await body(window, device); } finally { window.Close(); hub.Dispose(); }
    }
    private static T? Find<T>(Control root, Func<T, bool> test) where T : Control { root.UpdateLayout(); return root.GetVisualDescendants().OfType<T>().FirstOrDefault(test); }
    private static Button? Button(Control root, string name) => Find<Button>(root, b => Avalonia.Automation.AutomationProperties.GetName(b) == name);
    private static TextBox? Field(Control root) => Find<TextBox>(root, t => Avalonia.Automation.AutomationProperties.GetName(t) == LinuxStrings.ApprovalsDetail_Secret_1);
    private static void Click(Button button) => button.RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Avalonia.Controls.Button.ClickEvent));

    [Fact]
    public Task TheTypedValueGoesToTheSourceOnceAndTheFieldIsEmptyAfterAFailedSend() => Ui.Run(() => Run(async (window, device) =>
    {
        var field = Field(window)!; Assert.Equal('●', field.PasswordChar);
        Assert.Null(Button(window, LinuxStrings.ApprovalsDetail_Answering_12));   // no option and no free-text answer on a secret card
        field.Text = "s3cret"; Click(Button(window, LinuxStrings.ApprovalsDetail_Answering_4)!);
        for (var wait = 0; wait < 50 && device.Secrets.Count == 0; wait++) await Task.Delay(20);
        Assert.Equal([("s3cret", 4L)], device.Secrets);
        Avalonia.Threading.Dispatcher.UIThread.RunJobs();
        Assert.Equal("", Field(window)!.Text ?? "");   // emptied whatever the result (Refused here): a retry is typed again
    }));

    [Fact]
    public Task DecliningSendsNoValue() => Ui.Run(() => Run(async (window, device) =>
    {
        Click(Button(window, LinuxStrings.RequestCards_decline_1)!);
        for (var wait = 0; wait < 50 && device.Secrets.Count == 0; wait++) await Task.Delay(20);
        Assert.Equal([((string?)null, 4L)], device.Secrets);
    }));
}
