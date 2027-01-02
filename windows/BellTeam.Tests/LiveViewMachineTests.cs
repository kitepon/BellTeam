using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

// The live view machines: the moves the screens rely on.
public sealed class LiveViewMachineTests
{
    [Theory]
    [InlineData("lattice-connection", "live reconnecting unsupported live notfound login")]
    [InlineData("diagram-view-connection", "live reconnecting unavailable live reconnecting gone")]
    [InlineData("work-graph-connection", "live unreadable reconnecting unsupported failed")]
    public void The_core_stream_reaches_the_state_asked_for(string id, string path) => Walk(new(StateMachines.Load(id)), path);

    [Theory]
    [InlineData("lattice-list", "old-server reconnecting login-required reading")]
    [InlineData("lattice-reminders", "saving saving-asked reading waiting reading idle")]
    public void The_app_read_reaches_the_state_asked_for(string id, string path) => Walk(new(StateMachines.Load(id, typeof(LatticeReminderModel).Assembly)), path);

    private static void Walk(StateMachineRunner machine, string path)
    {
        foreach (var next in path.Split(' ')) { machine.Send(next); Assert.Equal(next, machine.Value.GetValue<string>()); }
    }

    [Fact]
    public void A_history_read_keeps_unsupported_when_it_ends()
    {
        var machine = new StateMachineRunner(StateMachines.Load("history-feed"));
        machine.Send("LOAD"); machine.Send("FAILED"); machine.Send("UNSUPPORTED"); machine.Send("END");
        Assert.Equal("unsupported", machine.Value["read"]!.GetValue<string>());
        machine.Send("RESET");
        Assert.Equal("idle", machine.Value["read"]!.GetValue<string>());
        Assert.Equal("ok", machine.Value["last"]!.GetValue<string>());
    }
}
