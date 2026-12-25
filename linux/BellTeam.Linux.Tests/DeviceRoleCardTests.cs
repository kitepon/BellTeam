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
            () => Task.FromResult("child"),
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
            () => Task.FromResult("parent"), null,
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
            () => Task.FromResult("child"),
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
            () => Task.FromResult("parent"), null, (_, _) => Task.FromResult<string?>(null),
            SignOutOthers: () => { calls++; return Task.FromResult(2); }), error => error.Message, CancellationToken.None);
        await parent.LoadAsync();
        Click(parent, "ほかの端末をサインアウト");
        await Task.Delay(50); Dispatcher.UIThread.RunJobs();
        Assert.Equal(1, calls);
        Assert.Contains(parent.Children.OfType<TextBlock>(), text => text.Text == "ほかの端末 2 台をサインアウトしました。");

        var child = new DeviceRoleCard(() => new DeviceRoleOperations(
            () => Task.FromResult("child"), _ => Task.FromResult("parent"), null,
            SignOutOthers: () => Task.FromResult(0)), error => error.Message, CancellationToken.None);
        await child.LoadAsync();
        Assert.DoesNotContain(child.Children.OfType<Button>(), button => (string?)button.Content == "ほかの端末をサインアウト");
    });

    // F8: a parent whose account card approves (it holds the purchase) has no second paste box here, and the account card learns the role.
    [Fact]
    public Task ParentApprovingElsewhereShowsNoPasteBoxAndTellsItsRole() => Ui.Run(async () =>
    {
        var card = new DeviceRoleCard(() => new DeviceRoleOperations(() => Task.FromResult("parent"), null, null,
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
        var card = new DeviceRoleCard(() => new DeviceRoleOperations(() => Task.FromResult(role), null, null), error => error.Message, CancellationToken.None);
        await card.LoadAsync();
        Assert.Empty(card.Children);
    });

    private static void Click(DeviceRoleCard card, string label)
    {
        card.Children.OfType<Button>().Single(button => Equals(label, button.Content))
            .RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Dispatcher.UIThread.RunJobs();
    }
}
