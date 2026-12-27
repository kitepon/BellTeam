using System.Net;
using System.Net.Http.Json;
using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Kitepon.LoginBilling.Desktop;

namespace BellTeam.Linux;

public sealed class DeviceRoleCardTests
{
    [Theory]
    [InlineData("Appleで引き継ぐ", "apple")]
    [InlineData("Googleで引き継ぐ", "google")]
    public Task RegisteredChildPromotesThenConfirmsAnotherChild(string action, string provider) => Ui.Run(async () =>
    {
        string? recovered = null;
        var approved = new TaskCompletionSource<bool>();
        var card = new DeviceRoleCard(() => new DeviceRoleOperations(
            () => Task.FromResult<string?>("child"),
            chosen => { recovered = chosen; return Task.FromResult("parent"); },
            async (code, confirm) =>
            {
                Assert.Equal("bound-code", code);
                Assert.False(await confirm("owner"));
                var accepted = await confirm("child");
                approved.SetResult(accepted);
                return accepted ? "https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbr1:fixture" : null;
            }), error => error.Message, CancellationToken.None);

        await card.LoadAsync();
        Click(card, "使えない親端末から引き継ぐ");
        Assert.Null(recovered);
        Click(card, action);
        Assert.Equal(provider, recovered);
        Assert.Single(card.Children.OfType<TextBox>()).Text = " bound-code ";
        Dispatcher.UIThread.RunJobs();
        Click(card, "別の端末を承認する");
        Assert.False(approved.Task.IsCompleted);
        Click(card, "承認");
        Assert.True(await approved.Task.WaitAsync(TimeSpan.FromSeconds(2)));
        Dispatcher.UIThread.RunJobs();
        Assert.Single(card.Children.OfType<QrView>());
    });

    // Contract 1.75 11.12: the working old parent answers a hand-over request (role parent) like a child's; the child's Settings route asks with handOver and shows the QR and the join code.
    [Fact]
    public Task OldParentAcceptsAParentRequestAndChildAsksForHandOver() => Ui.Run(async () =>
    {
        string? asked = null;
        var parentCard = new DeviceRoleCard(() => new DeviceRoleOperations(
            () => Task.FromResult<string?>("parent"), null,
            async (code, confirm) => { var yes = await confirm("parent"); return yes ? "https://login-billing.kitepon.dev/join/dev.kitepon.bellbot#lbr1:fixture" : null; }), error => error.Message, CancellationToken.None);
        await parentCard.LoadAsync();
        Assert.Single(parentCard.Children.OfType<TextBox>()).Text = "pasted-parent-request";
        Dispatcher.UIThread.RunJobs();
        Click(parentCard, "別の端末を承認する");
        await Task.Delay(50); Dispatcher.UIThread.RunJobs();
        Assert.Contains(parentCard.Children.OfType<TextBlock>(), text => text.Text == LinuxStrings.DeviceRoleCard_StepDown);   // the old parent is warned that it steps down
        Click(parentCard, "承認");
        Dispatcher.UIThread.RunJobs();
        await Task.Delay(50); Dispatcher.UIThread.RunJobs();
        Assert.Single(parentCard.Children.OfType<QrView>());

        var shown = new TaskCompletionSource();
        var childCard = new DeviceRoleCard(() => new DeviceRoleOperations(
            () => Task.FromResult<string?>("child"),
            _ => Task.FromResult("parent"),
            null,
            async (provider, show, cancel) => { asked = provider; show(new HandOverView("lbq4:sample", _ => Task.FromResult("lbc1:sample"), _ => Task.FromResult<string?>(null))); shown.SetResult(); await Task.Delay(Timeout.Infinite, cancel); return "child"; }),
            error => error.Message, CancellationToken.None);
        await childCard.LoadAsync();
        Click(childCard, "使える親端末から引き継ぐ");
        Assert.Contains(childCard.Children.OfType<Button>(), button => (string?)button.Content == "使えない親端末から引き継ぐ" || (string?)button.Content == "Appleで引き継ぐ");
        Click(childCard, "Googleで引き継ぐ");
        await shown.Task.WaitAsync(TimeSpan.FromSeconds(2)); Dispatcher.UIThread.RunJobs();
        Assert.Equal("google", asked);
        Assert.Single(childCard.Children.OfType<QrView>());
    });

    // Contract 1.75 11 (B5): only a parent's card holds "sign out other devices"; it shows how many the server removed.
    [Fact]
    public Task ParentSignsOutOthersAndChildHasNoButton() => Ui.Run(async () =>
    {
        var calls = 0;
        var parent = new DeviceRoleCard(() => new DeviceRoleOperations(
            () => Task.FromResult<string?>("parent"), null, (_, _) => Task.FromResult<string?>(null),
            SignOutOthers: () => { calls++; return Task.FromResult(2); }), error => error.Message, CancellationToken.None);
        await parent.LoadAsync();
        Click(parent, "ほかの端末をサインアウト");
        await Task.Delay(50); Dispatcher.UIThread.RunJobs();
        Assert.Equal(1, calls);
        Assert.Contains(parent.Children.OfType<TextBlock>(), text => text.Text == "ほかの端末 2 台をサインアウトしました。");

        var child = new DeviceRoleCard(() => new DeviceRoleOperations(
            () => Task.FromResult<string?>("child"), _ => Task.FromResult("parent"), null,
            SignOutOthers: () => Task.FromResult(0)), error => error.Message, CancellationToken.None);
        await child.LoadAsync();
        Assert.DoesNotContain(child.Children.OfType<Button>(), button => (string?)button.Content == "ほかの端末をサインアウト");
    });

    // F8: a parent whose account card approves (it holds the purchase) has no second paste box here, and the account card learns the role.
    [Fact]
    public Task ParentApprovingElsewhereShowsNoPasteBoxAndTellsItsRole() => Ui.Run(async () =>
    {
        var card = new DeviceRoleCard(() => new DeviceRoleOperations(() => Task.FromResult<string?>("parent"), null, null,
            SignOutOthers: () => Task.FromResult(0)), error => error.Message, CancellationToken.None);
        var told = new List<string?>();
        card.RoleShown += () => told.Add(card.Role);
        await card.LoadAsync();
        await card.LoadAsync();
        Assert.Empty(card.Children.OfType<TextBox>());
        Assert.Single(card.Children.OfType<Button>());
        Assert.Equal(["parent"], told);
    });

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public Task ActualFactoryReadsRoleFromKeyWithEmptySignIn(bool hasKey) => Ui.Run(async () =>
    {
        var storage = Directory.CreateTempSubdirectory("bellteam-device-role-");
        try
        {
            var key = hasKey ? await DeviceKeys.ForApp(storage.FullName).ForAccountAsync("apple", "fixture-child") : null;
            Assert.Null(LocalStore.ForApp(storage.FullName).Read());
            using var body = new RoleBody();
            var card = LinuxAccountStore.CreateRoleCard(new Uri("https://body.example"), CancellationToken.None, storage.FullName, body);
            await card.LoadAsync();
            if (key is null)
            {
                Assert.Null(body.Path);
                Assert.Empty(card.Children);
                return;
            }
            Assert.Equal(new Uri("https://body.example/api/device-roles/keys/me"), body.Path);
            Assert.Contains($"k={key} ", body.Signature);
            Assert.Empty(card.Children.OfType<Button>());   // a PC child is never offered promotion (contract 1.70 11.13 rule 3)
            Assert.Null(LocalStore.ForApp(storage.FullName).Read());
        }
        finally { storage.Delete(recursive: true); }
    });

    // Contract 1.76 11.12: a read starts no entry. Only a parent start the person already asked for (no server then) runs; otherwise the lost registration is dropped.
    [Theory]
    [InlineData(false, null, "lost")]
    [InlineData(true, "parent", "start,entered-none")]
    public async Task AReadStartsAnEntryOnlyForAWaitingParentStart(bool waiting, string? expected, string trace)
    {
        var steps = new List<string>(); var registered = false;
        var role = await DeviceRoleCard.ReadEntryAsync(
            () => registered ? Task.FromResult("parent") : throw new Kitepon.LoginBilling.Desktop.LoginBillingException("not_signed_in", 401),
            error => error is Kitepon.LoginBilling.Desktop.LoginBillingException { Code: "not_signed_in" },
            () => Task.FromResult(waiting),
            () => { registered = true; steps.Add("start"); return Task.CompletedTask; },
            () => { steps.Add("lost"); return Task.CompletedTask; },
            () => steps.Add("entered"), () => "kept reply");
        Assert.Equal(expected, role);
        Assert.Equal(trace.Replace(",entered-none", ""), string.Join(',', steps));
    }

    [Fact]
    public async Task ARefusalOtherThanNotSignedInIsNotReadAsUnregistered()
    {
        var refusal = await Assert.ThrowsAsync<Kitepon.LoginBilling.Desktop.LoginBillingException>(() => DeviceRoleCard.ReadEntryAsync(
            () => throw new Kitepon.LoginBilling.Desktop.LoginBillingException("bad_request", 400), error => error is Kitepon.LoginBilling.Desktop.LoginBillingException { Code: "not_signed_in" },
            () => Task.FromResult(true), () => Task.CompletedTask, () => Task.CompletedTask, () => { }, () => null));
        Assert.Equal("bad_request", refusal.Code);
    }

    [Fact]
    public Task AnUnregisteredPurchaserIsOfferedTheStartTheChildJoinAndTheHandOver() => Ui.Run(async () =>
    {
        var started = 0;
        var card = new DeviceRoleCard(() => new DeviceRoleOperations(() => Task.FromResult<string?>(null), null, null,
            HandOver: (_, _, _) => Task.FromResult("parent"), Start: () => { started++; return Task.FromResult<string?>("parent"); }, Join: (_, _, _) => Task.FromResult("child")),
            error => error.Message, CancellationToken.None);
        await card.LoadAsync();
        Button Named(string title) => card.Children.OfType<Button>().Single(button => Equals(button.Content, title));
        Assert.Equal(new object?[] { LinuxStrings.DeviceRoleCard_StartParent, LinuxStrings.DeviceRoleCard_JoinAsChild, LinuxStrings.DeviceRoleCard_HandOverStart },
            card.Children.OfType<Button>().Select(button => button.Content).ToArray());
        Assert.Equal(0, started);
        Named(LinuxStrings.DeviceRoleCard_StartParent).RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Button.ClickEvent));
        Assert.Equal(0, started);   // the confirmation stands between the offer and keys/start
        Named(LinuxStrings.DeviceRoleCard_StartParent).RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Button.ClickEvent));
        Assert.Equal(1, started);
    });

    [Fact]
    public Task AFailedFirstReadKeepsItsErrorBanner() => Ui.Run(async () =>
    {
        var card = new DeviceRoleCard(() => new DeviceRoleOperations(() => throw new HttpRequestException("offline"), null, null), error => error.Message, CancellationToken.None);
        await card.LoadAsync();
        Assert.Single(card.Children);
    });

    // A purchase inside the settings notifies twice; the second notice arrives while the first read is still running and must not be lost.
    [Fact]
    public Task ARoleChangeDuringAReadIsReadAgain() => Ui.Run(async () =>
    {
        var first = new TaskCompletionSource<string?>();
        var opened = 0;
        var card = new DeviceRoleCard(() => ++opened == 1
            ? new DeviceRoleOperations(() => first.Task, null, null)
            : new DeviceRoleOperations(() => Task.FromResult<string?>("child"), null, null), error => error.Message, CancellationToken.None);
        var load = card.LoadAsync();
        await card.LoadAsync();
        first.SetResult("parent");
        await load;
        Assert.Equal(2, opened);
        Assert.Equal("child", card.Role);
    });

    // The return link is taken while a read that was already on its way answers 401: that answer is about the old registration.
    [Theory]
    [InlineData(null, "new reply")]
    [InlineData("old reply", "new reply")]
    [InlineData(null, null)]
    public async Task AStaleReadNeverDropsWhatArrivedWhileItRan(string? before, string? after)
    {
        var held = before; var lost = 0;
        var role = await DeviceRoleCard.ReadEntryAsync(
            () => { held = after; throw new Kitepon.LoginBilling.Desktop.LoginBillingException("not_signed_in", 401); },
            error => error is Kitepon.LoginBilling.Desktop.LoginBillingException { Code: "not_signed_in" },
            () => Task.FromResult(false), () => Task.CompletedTask, () => { lost++; return Task.CompletedTask; }, () => { }, () => held);
        Assert.Null(role);
        Assert.Equal(0, lost);
    }

    // The callers pass the whole kept reply as held: a Google one has no Until, and it is read anew each time.
    [Fact]
    public async Task AKeptReplyWithNoEndDateIsStillLost()
    {
        var lost = 0;
        await DeviceRoleCard.ReadEntryAsync(
            () => throw new Kitepon.LoginBilling.Desktop.LoginBillingException("not_signed_in", 401),
            error => error is Kitepon.LoginBilling.Desktop.LoginBillingException { Code: "not_signed_in" },
            () => Task.FromResult(false), () => Task.CompletedTask, () => { lost++; return Task.CompletedTask; }, () => { },
            () => new Kitepon.LoginBilling.Desktop.LocalPaid("product", null, "google"));
        Assert.Equal(1, lost);
    }

    private sealed class RoleBody : HttpMessageHandler
    {
        public Uri? Path { get; private set; }
        public string Signature { get; private set; } = "";

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            Path = request.RequestUri;
            Signature = request.Headers.GetValues("Login-Billing-Key").Single();
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
            {
                RequestMessage = request,
                Content = JsonContent.Create(new { entry = "fixture-entry", role = "child" }),
            });
        }
    }

    // A PC is never a parent and cannot be promoted (contract 1.70 11.13, 1.75 11.12): its role card has no action, so it draws nothing (no lone heading).
    [Theory]
    [InlineData("child")]
    [InlineData("parent")]
    public Task PcRoleWithoutActionsDrawsNoCard(string role) => Ui.Run(async () =>
    {
        var card = new DeviceRoleCard(() => new DeviceRoleOperations(() => Task.FromResult<string?>(role), null, null), error => error.Message, CancellationToken.None);
        await card.LoadAsync();
        Assert.Empty(card.Children);
    });

    // F8: a poll shows the demotion, and a later promotion on the same card is told again.
    [Fact]
    public Task PollDemotesAParentAndARecoveryPromotesItAgain() => Ui.Run(async () =>
    {
        var server = "parent";
        var card = new DeviceRoleCard(() => new DeviceRoleOperations(() => Task.FromResult<string?>(server), _ => Task.FromResult("parent"), null,
            SignOutOthers: () => Task.FromResult(0)), error => error.Message, CancellationToken.None);
        var told = new List<string?>();
        card.RoleShown += () => told.Add(card.Role);
        await card.LoadAsync();
        await card.FollowRoleAsync();
        server = "child";
        await card.FollowRoleAsync();
        Assert.Contains(card.Children.OfType<TextBlock>(), text => text.Text == LinuxStrings.DeviceRoleCard_HeadingChild);
        await card.FollowRoleAsync();
        Click(card, "使えない親端末から引き継ぐ");
        Click(card, "Appleで引き継ぐ");
        Assert.Equal(["parent", "child", "parent"], told);
    });

    private static void Click(DeviceRoleCard card, string label)
    {
        card.Children.OfType<Button>().Single(button => Equals(label, button.Content))
            .RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Dispatcher.UIThread.RunJobs();
    }
}
