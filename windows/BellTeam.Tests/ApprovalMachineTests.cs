using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// The Approval Box machines: the moves the window relies on.
public sealed class ApprovalMachineTests
{
    private static StateMachineRunner Of(string id) => new(StateMachines.Load(id, typeof(LatticeReminderModel).Assembly));
    private static string At(StateMachineRunner machine) => machine.Value.GetValue<string>();

    [Fact]
    public void An_answer_is_sent_and_can_come_back_to_the_confirm()
    {
        var machine = Of("approval-answer");
        machine.Send("sending"); Assert.Equal("sending", At(machine));
        machine.Send("confirm"); Assert.Equal("confirm", At(machine));
    }

    [Theory]
    [InlineData("confirm-step", "confirm", "busy", "idle")]
    [InlineData("lattice-connect", "opening", "waiting", "denied")]
    public void The_state_asked_for_is_reached(string id, string first, string second, string third)
    {
        var machine = Of(id);
        foreach (var next in new[] { first, second, third }) { machine.Send(next); Assert.Equal(next, At(machine)); }
    }

    [Fact]
    public void The_key_list_follows_what_the_read_said()
    {
        var machine = new StateMachineRunner(StateMachines.Load("secret-keys"));
        foreach (var next in new[] { "failed", "loading", "unsupported", "loading", "loaded" }) { machine.Send(next); Assert.Equal(next, At(machine)); }
    }
}
