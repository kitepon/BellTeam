using BellTeam.Core;

namespace BellTeam.Tests;

// startup-screen.machine.json has one state per StartupPhase, and each is reachable from any other.
public class StartupScreenMachineTests
{
    [Fact]
    public void ShowsEveryPhaseFromAnyOther()
    {
        var machine = new StateMachineRunner(StateMachines.Load("startup-screen", typeof(BellTeam.App.MainWindow).Assembly));
        foreach (var from in Enum.GetValues<StartupPhase>())
            foreach (var to in Enum.GetValues<StartupPhase>())
            {
                machine.Send(from.ToString());
                machine.Send(to.ToString());
                Assert.Equal(to, Enum.Parse<StartupPhase>(machine.Value.GetValue<string>(), ignoreCase: true));
            }
    }
}
