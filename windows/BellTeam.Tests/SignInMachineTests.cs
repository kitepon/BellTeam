using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// The sign-in machines of the Windows app: the moves the screens rely on.
public sealed class SignInMachineTests
{
    private static StateMachineRunner Of(string id) => new(StateMachines.Load(id, typeof(LatticeReminderModel).Assembly));
    private static string At(StateMachineRunner machine) => machine.Value.GetValue<string>();

    [Fact]
    public void A_try_goes_to_the_browser_then_the_request_and_back()
    {
        var machine = Of("account-sign-in");
        machine.Send("SHOWN"); Assert.Equal("idle", At(machine));
        machine.Send("START"); machine.Send("SHOWN"); Assert.Equal("request", At(machine));
        machine.Send("START"); Assert.Equal("browser", At(machine));
        machine.Send("END"); Assert.Equal("idle", At(machine));
    }

    [Fact]
    public void An_install_press_follows_and_ends()
    {
        var machine = Of("harness-install");
        machine.Send("PRESS"); machine.Send("FOLLOW"); Assert.Equal("pressing", At(machine));
        machine.Send("ANSWERED"); Assert.Equal("following", At(machine));
        machine.Send("END"); machine.Send("FOLLOW"); Assert.Equal("following", At(machine));
    }

    [Fact]
    public void A_started_login_and_a_stale_read_come_back()
    {
        var login = Of("harness-login");
        login.Send("STARTED"); login.Send("STARTED"); Assert.Equal("started", At(login));
        login.Send("ENDED"); Assert.Equal("none", At(login));
        var read = new StaleRead();
        read.Set(true); read.Set(true); Assert.True(read.Stale);
        read.Set(false); Assert.False(read.Stale);
    }
}
