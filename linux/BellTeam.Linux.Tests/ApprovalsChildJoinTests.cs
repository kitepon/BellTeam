using Avalonia.Controls;
using Avalonia.VisualTree;
using BellTeam.Core;
using Kitepon.ApprovalBox.Client;

namespace BellTeam.Linux;

// child-join.md, "The one screen": each state of the table with its words and action, and the never-a-parent rule. The component is stood in by JoinFixtureSource.
public sealed class ApprovalsChildJoinTests
{
    private sealed class Device : IApprovalSource
    {
        public IReadOnlyList<ViewDecision> Decisions => [];
        public ClientState State { get; set; } = new(ClientStatus.Live);
        public event Action? Changed;
        public Func<CancellationToken, Task<string>>? BoundCode { get; init; }
        public Task<AnswerResult> AnswerAsync(string decisionId, string? optionId, string? text, long version) => Task.FromResult<AnswerResult>(new AnswerResult.Accepted(null));
        public Task<AnswerResult> HoldAsync(string decisionId, bool held) => Task.FromResult<AnswerResult>(new AnswerResult.Accepted(null));
        public void Refresh() => Changed?.Invoke();
        public Task<byte[]?> AttachmentAsync(string decisionId, string attachmentId) => Task.FromResult<byte[]?>(null);
    }

    private static async Task<(ApprovalsWindow Window, JoinFixtureSource Source, Device Device)> OpenAsync(ChildJoinState join, ClientState? state = null, Func<CancellationToken, Task<string>>? boundCode = null)
    {
        var workspace = new LinuxWorkspace(origin => new BellApi(origin, new ApprovalsFixture("connected")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var device = new Device { BoundCode = boundCode }; if (state is { } s) device.State = s;
        var source = new JoinFixtureSource(device, join);
        var window = new ApprovalsWindow(new ApprovalsHub(workspace, source), workspace, (_, _) => { }, (_, _) => { });
        window.Show(); for (var wait = 0; wait < 100 && !window.Settled; wait++) await Task.Delay(20);
        return (window, source, device);
    }
    private static List<string?> Texts(Control root) { root.UpdateLayout(); return [.. root.GetVisualDescendants().OfType<TextBlock>().Select(t => t.Text)]; }
    private static bool Has(Control root, string text) => Texts(root).Any(t => (t ?? "").Contains(text, StringComparison.Ordinal));
    private static Button? Find(Control root, string label) => root.GetVisualDescendants().OfType<Button>().FirstOrDefault(b => Avalonia.Automation.AutomationProperties.GetName(b) == label);
    private static void Click(Button button) { button.RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Button.ClickEvent)); Avalonia.Threading.Dispatcher.UIThread.RunJobs(); }

    // A child never offers to add another device, a purchase or a plan (the Owner: BellTeam's window is never a parent).
    private static void NeverAParent(Control root)
    {
        var all = string.Join("\n", Texts(root)) + string.Join("\n", root.GetVisualDescendants().OfType<Button>().Select(b => Avalonia.Automation.AutomationProperties.GetName(b)));
        foreach (var word in new[] { "ほかの端末を追加", "この端末を親にする", "購入", "プラン", "料金" }) Assert.DoesNotContain(word, all);
    }

    [Fact]
    public Task NotJoinedShowsTheSignInAndTheTwoButtons() => Ui.Run(async () =>
    {
        var (window, source, _) = await OpenAsync(new(JoinPhase.NotJoined));
        try
        {
            Assert.True(Has(window, ChildJoinText.Title)); Assert.True(Has(window, ChildJoinText.Lead)); Assert.True(Has(window, LocalFormText.FirstSignInChildOnly));
            Click(Find(window, SignInText.Apple)!); Click(Find(window, SignInText.Google)!);
            Assert.Equal(["join:apple", "join:google"], source.Calls);
            NeverAParent(window);
        }
        finally { window.Close(); }
    });

    // login-billing 1.60/1.61 (Owner 2026-11-27): the code beside the QR for Approval Box's paste field, and the library's own words for a local-network failure, shown as they are.
    [Fact]
    public Task WaitingShowsTheJoinCodeAndFailedShowsTheLibrarysWords() => Ui.Run(async () =>
    {
        var (window, source, device) = await OpenAsync(new(JoinPhase.Waiting, "https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbq4:test", DateTimeOffset.Now.AddMinutes(5), JoinCode: "https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbj1:code"));
        try
        {
            Assert.True(Has(window, "#lbj1:code")); Assert.True(Has(window, ChildJoinText.CodeHint));
            source.Current = new(JoinPhase.Failed, Code: "not_answering", Words: "QRを出している端末が応答しません。");
            device.Refresh(); await Task.Delay(100); Avalonia.Threading.Dispatcher.UIThread.RunJobs(); Assert.True(Has(window, "QRを出している端末が応答しません。")); Assert.False(Has(window, ChildJoinText.Failed));
        }
        finally { window.Close(); }
    });
    [Fact]
    public Task WaitingCanShowTheBoundCodeWithoutReplacingTheQr() => Ui.Run(async () =>
    {
        const string firstCode = "fixture-bound-code";
        const string staleCode = "fixture-stale-code";
        var first = new TaskCompletionSource<string>();
        var second = new TaskCompletionSource<string>();
        var tokens = new List<CancellationToken>();
        var waiting = new ChildJoinState(JoinPhase.Waiting,
            "https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbq4:fixture", DateTimeOffset.UtcNow.AddMinutes(5));
        var (window, source, device) = await OpenAsync(waiting, boundCode: token =>
        {
            tokens.Add(token);
            return tokens.Count == 1 ? first.Task : second.Task;
        });
        try
        {
            Assert.True(Has(window, ChildJoinText.WaitingTitle));
            Assert.Empty(tokens);
            Click(Find(window, ChildJoinText.CodeLabel)!);

            source.Current = waiting with { };
            device.Refresh();
            Assert.True(Has(window, ChildJoinText.WaitingTitle));
            Assert.False(Assert.Single(tokens).IsCancellationRequested);
            Assert.False(Find(window, ChildJoinText.CodeLabel)!.IsEnabled);

            first.SetResult(firstCode);
            Avalonia.Threading.Dispatcher.UIThread.RunJobs();
            Assert.True(Has(window, firstCode));
            Assert.NotNull(Find(window, LocalFormText.CodeCopy));

            device.Refresh();
            Assert.True(Has(window, firstCode));
            Assert.NotNull(Find(window, LocalFormText.CodeCopy));

            source.Current = waiting with { QrLink = waiting.QrLink + "-new" };
            device.Refresh();
            Assert.False(Has(window, firstCode));
            Assert.Null(Find(window, LocalFormText.CodeCopy));
            Click(Find(window, ChildJoinText.CodeLabel)!);
            Assert.Equal(2, tokens.Count);

            source.Current = waiting with { QrLink = waiting.QrLink + "-replacement" };
            device.Refresh();
            Assert.True(Has(window, ChildJoinText.WaitingTitle));
            Assert.True(tokens[1].IsCancellationRequested);
            second.SetResult(staleCode);
            Avalonia.Threading.Dispatcher.UIThread.RunJobs();
            Assert.False(Has(window, staleCode));
            Assert.Null(Find(window, LocalFormText.CodeCopy));
            Assert.True(Find(window, ChildJoinText.CodeLabel)!.IsEnabled);
        }
        finally { window.Close(); }
    });

    // On a phone the parent is usually this same phone: the first action opens the code in 決裁箱, the hint covers both cases and the PC's QR sentence is gone (Tronie 11/27); a PC has no open button.
    [Fact]
    public Task OnAPhoneTheCodeOpensInTheParentFirst() => Ui.Run(async () =>
    {
        var opened = new List<string>();
        var state = new ChildJoinState(JoinPhase.Waiting, "https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbq4:test", DateTimeOffset.Now.AddMinutes(5), JoinCode: "https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbj1:code");
        JoinCodeView.OpenOnThisPhone = opened.Add;
        try
        {
            var (window, _, _) = await OpenAsync(state);
            try
            {
                var buttons = window.GetVisualDescendants().OfType<Button>().Select(button => button.Content as string).ToList();
                Assert.True(buttons.IndexOf(ChildJoinText.CodeOpen) is >= 0 and var at && at < buttons.IndexOf(LocalFormText.CodeCopy));
                Assert.True(Has(window, ChildJoinText.CodeHintPhone)); Assert.False(Has(window, LocalFormText.Qr));
                Click(Find(window, ChildJoinText.CodeOpen)!);
                Assert.Equal(["https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbj1:code"], opened);
            }
            finally { window.Close(); }
        }
        finally { JoinCodeView.OpenOnThisPhone = null; }
        var (pc, _, _) = await OpenAsync(state);
        try { Assert.Null(Find(pc, ChildJoinText.CodeOpen)); Assert.True(Has(pc, ChildJoinText.CodeHint)); }
        finally { pc.Close(); }
    });
    [Fact] public void OtherAccountKeepsItsOwnSentenceAndOtherFailuresTakeTheLibrarysWords() { Assert.Equal(ChildJoinText.OtherAccount, ChildJoinText.FailedLine("other_account", "words")); Assert.Equal("words", ChildJoinText.FailedLine("unreachable_same_wifi", "words")); Assert.Equal(ChildJoinText.Failed, ChildJoinText.FailedLine("x")); }

    [Fact]
    public Task SigningInOffersOnlyTheWayOut() => Ui.Run(async () =>
    {
        var (window, source, _) = await OpenAsync(new(JoinPhase.SigningIn));
        try { Assert.True(Has(window, SignInText.Waiting)); Assert.Null(Find(window, SignInText.Apple)); Click(Find(window, SignInText.Cancel)!); Assert.Equal(["cancel"], source.Calls); }
        finally { window.Close(); }
    });

    [Fact]
    public Task WaitingShowsTheQrTheValidityTheOwnersSentenceAndCancel() => Ui.Run(async () =>
    {
        var (window, source, _) = await OpenAsync(new(JoinPhase.Waiting, "https://login-billing.kitepon.dev/join/dev.kitepon.approvalbox#lbq4:test", DateTimeOffset.Now.AddMinutes(5)));
        try
        {
            Assert.True(Has(window, ChildJoinText.WaitingTitle)); Assert.NotEmpty(window.GetVisualDescendants().OfType<QrView>()); Assert.True(Has(window, " まで有効")); Assert.True(Has(window, LocalFormText.Qr));
            Click(Find(window, ChildJoinText.LeaveNo)!); Assert.Equal(["cancel"], source.Calls); NeverAParent(window);
        }
        finally { window.Close(); }
    });

    [Fact]
    public Task FailedAsksTheSameSignInAgainAndRemovedStartsClean() => Ui.Run(async () =>
    {
        // After a sign-in the person chose, a failure offers 「もう一度つなぐ」 with that provider; a failure with no choice known shows the two buttons (requestJoin always takes a provider).
        var (started, startedSource, startedDevice) = await OpenAsync(new(JoinPhase.NotJoined));
        try
        {
            Click(Find(started, SignInText.Google)!); startedSource.Current = new(JoinPhase.Failed); startedDevice.Refresh(); await Task.Delay(100); Avalonia.Threading.Dispatcher.UIThread.RunJobs();
            Assert.True(Has(started, ChildJoinText.Failed)); Click(Find(started, ChildJoinText.ConnectAgain)!); Assert.Equal(["join:google", "join:google"], startedSource.Calls);
        }
        finally { started.Close(); }
        var (failed, _, _) = await OpenAsync(new(JoinPhase.Failed));
        try { Assert.True(Has(failed, ChildJoinText.Failed)); Assert.Null(Find(failed, ChildJoinText.ConnectAgain)); Assert.NotNull(Find(failed, SignInText.Apple)); Assert.NotNull(Find(failed, SignInText.Google)); } finally { failed.Close(); }
        var (other, _, _) = await OpenAsync(new(JoinPhase.Failed, Code: "other_account"));
        try { Assert.True(Has(other, ChildJoinText.OtherAccount)); Assert.False(Has(other, "other_account")); } finally { other.Close(); }
        var (removed, _, _) = await OpenAsync(new(JoinPhase.NotJoined, Removed: true));
        try { Assert.True(Has(removed, ChildJoinText.Removed)); Assert.True(Has(removed, ChildJoinText.Title)); Assert.NotNull(Find(removed, SignInText.Apple)); Assert.NotNull(Find(removed, SignInText.Google)); } finally { removed.Close(); }
    });

    [Fact]
    public Task JoinedIsTheNormalWindowAndLeavingTakesTwoSteps() => Ui.Run(async () =>
    {
        var (window, source, _) = await OpenAsync(new(JoinPhase.Joined));
        try
        {
            Assert.False(Has(window, ChildJoinText.Title));   // the normal 決裁箱, not the join screen
            await window.OpenLinkForRenderAsync(); Avalonia.Threading.Dispatcher.UIThread.RunJobs();
            Assert.True(Has(window, ChildJoinText.Joined));
            Click(Find(window, ChildJoinText.Leave)!); Assert.Empty(source.Calls);   // one step does nothing
            Click(Find(window, ChildJoinText.LeaveNo)!); Assert.Empty(source.Calls); Assert.NotNull(Find(window, ChildJoinText.Leave));
            Click(Find(window, ChildJoinText.Leave)!); Click(Find(window, ChildJoinText.LeaveYes)!); await Task.Delay(100); Avalonia.Threading.Dispatcher.UIThread.RunJobs();
            Assert.Equal(["leave"], source.Calls); Assert.True(Has(window, ChildJoinText.Title));   // left: the not-joined screen
            NeverAParent(window);
        }
        finally { window.Close(); }
    });

    [Fact]
    public Task JoinedKeepsTheExistingNotesForReconnectingNotEntitledAndUpdate() => Ui.Run(async () =>
    {
        foreach (var (state, words) in new (ClientState, string)[] { (new(ClientStatus.Reconnecting, "x"), Approvals.DeviceReconnecting), (new(ClientStatus.NotEntitled), Approvals.DeviceNotEntitled), (new(ClientStatus.UpdateRequired), Approvals.DeviceUpdateNeeded) })
        {
            var (window, _, _) = await OpenAsync(new(JoinPhase.Joined), state);
            try { Assert.True(Has(window, words)); NeverAParent(window); } finally { window.Close(); }
        }
    });

    [Fact]
    public Task WithoutAChildJoinTheWindowKeepsItsPresentBehaviour() => Ui.Run(async () =>
    {
        var workspace = new LinuxWorkspace(origin => new BellApi(origin, new ApprovalsFixture("connected")));
        await workspace.ConnectAsync("http://localhost", listen: false);
        var window = new ApprovalsWindow(new ApprovalsHub(workspace, new Device()), workspace, (_, _) => { }, (_, _) => { });
        window.Show(); for (var wait = 0; wait < 100 && !window.Settled; wait++) await Task.Delay(20);
        try { Assert.False(Has(window, ChildJoinText.Title)); } finally { window.Close(); }
    });

    // A code that needs a second sign-in elsewhere (Linux, SEC-116): the wait is named beside the button with やめる, and a cancel or a failure frees the button; a quiet failure (null) shows no line.
    [Fact]
    public Task TheBoundCodeWaitIsNamedCancellableAndItsFailuresAreHandled() => Ui.Run(async () =>
    {
        var pending = new TaskCompletionSource<string>(); var calls = 0;
        var panel = ApprovalsWindow.BoundJoinCode(token => { calls++; return calls == 1 ? Task.Delay(Timeout.Infinite, token).ContinueWith<string>(_ => "", token) : pending.Task; }, "hint", SignInText.Waiting, ex => ex is TimeoutException ? null : "failed-line");
        var window = new Window { Content = panel }; window.Show();
        try
        {
            Assert.True(Find(window, ChildJoinText.CodeLabel)!.IsEnabled);
            Click(Find(window, ChildJoinText.CodeLabel)!);
            Assert.False(Find(window, ChildJoinText.CodeLabel)!.IsEnabled);
            Assert.True(Has(window, SignInText.Waiting));
            Click(Find(window, SignInText.Cancel)!);
            for (var wait = 0; wait < 100 && !Find(window, ChildJoinText.CodeLabel)!.IsEnabled; wait++) { await Task.Delay(20); Avalonia.Threading.Dispatcher.UIThread.RunJobs(); }
            Assert.True(Find(window, ChildJoinText.CodeLabel)!.IsEnabled);
            Assert.False(Has(window, "failed-line"));
            Click(Find(window, ChildJoinText.CodeLabel)!);
            pending.SetException(new TimeoutException());
            for (var wait = 0; wait < 100 && !Find(window, ChildJoinText.CodeLabel)!.IsEnabled; wait++) { await Task.Delay(20); Avalonia.Threading.Dispatcher.UIThread.RunJobs(); }
            Assert.True(Find(window, ChildJoinText.CodeLabel)!.IsEnabled);
            Assert.False(Has(window, "failed-line"));
        }
        finally { window.Close(); }
    });
}
