using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;

namespace BellTeam.Linux;

public sealed class DeviceRoleCardTests
{
    [Fact]
    public Task RegisteredChildPromotesThenConfirmsAnotherChild() => Ui.Run(async () =>
    {
        var recovered = false;
        var approved = new TaskCompletionSource<bool>();
        var card = new DeviceRoleCard(() => new DeviceRoleOperations(
            () => Task.FromResult("child"),
            () => { recovered = true; return Task.FromResult("parent"); },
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
        Assert.False(recovered);
        Click(card, "引き継ぐ");
        Assert.True(recovered);
        Assert.Single(card.Children.OfType<TextBox>()).Text = " bound-code ";
        Dispatcher.UIThread.RunJobs();
        Click(card, "別の端末を承認する");
        Assert.False(approved.Task.IsCompleted);
        Click(card, "承認");
        Assert.True(await approved.Task.WaitAsync(TimeSpan.FromSeconds(2)));
        Dispatcher.UIThread.RunJobs();
        Assert.Single(card.Children.OfType<QrView>());
    });

    [Fact]
    public Task KeylessDeviceHasNoRoleActions() => Ui.Run(async () =>
    {
        var card = new DeviceRoleCard(() => null, error => error.Message, CancellationToken.None);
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
