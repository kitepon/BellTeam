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
                Assert.False(await confirm("parent"));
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

    private static void Click(DeviceRoleCard card, string label)
    {
        card.Children.OfType<Button>().Single(button => Equals(label, button.Content))
            .RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Dispatcher.UIThread.RunJobs();
    }
}
