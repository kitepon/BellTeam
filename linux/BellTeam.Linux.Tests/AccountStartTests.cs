using Avalonia.Controls;
using Avalonia.LogicalTree;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Linux;

// Layer 1 stands before the server only on a first start that is not entitled, and always offers the free way in.
public sealed class AccountStartTests
{
    [Fact]
    public Task AFirstStartWithoutAPeriodShowsTheAccountWithTheFreeWayIn() => Ui.Run(async () =>
    {
        var window = new MainWindow(new LinuxWorkspace(), persistPlacement: false) { AutoRetry = false, AccountCheck = () => true };
        window.Show();
        await window.StartAfterAccountAsync(null);
        var gate = window.GetLogicalDescendants().OfType<LinuxAccountGate>().Single();
        Assert.Contains(LinuxStrings.AccountGate_SelfHost, gate.GetLogicalDescendants().OfType<TextBlock>().Select(block => block.Text));
        Assert.Contains(gate.GetLogicalDescendants().OfType<Button>(), button => button.IsVisible && Equals(Avalonia.Automation.AutomationProperties.GetName(button), LinuxStrings.AccountGate_ContinueFree));
        window.Close();
    });
}
