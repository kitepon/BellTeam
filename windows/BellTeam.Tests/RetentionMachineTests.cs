using System.Text.Json;
using System.Text.Json.Nodes;
using BellTeam.Core;

namespace BellTeam.Tests;

// retention.machine.json: the reread runs every 5 s while a sign-in is pending and stops when the page closes.
public class RetentionMachineTests
{
    private sealed class Clock : IStateMachineClock
    {
        private sealed class Waiting(Clock clock, Action run) : IDisposable { public Action Run => run; public void Dispose() => clock.Timers.Remove(Timers); private Waiting Timers => this; }
        private readonly List<Waiting> Timers = [];
        public int Armed => Timers.Count;
        public long Now { get; private set; }
        public IDisposable SetTimer(Action run, long milliseconds) { Assert.Equal(5000, milliseconds); var timer = new Waiting(this, run); Timers.Add(timer); return timer; }
        public void Fire() { var timer = Assert.Single(Timers); Now += 5000; timer.Run(); }
    }

    [Fact]
    public void RereadsWhilePendingAndStopsWhenClosed()
    {
        var clock = new Clock();
        var reads = 0;
        var machine = new StateMachineRunner(StateMachines.Load("retention", typeof(BellTeam.App.SettingsWindow).Assembly), new()
        {
            Clock = clock,
            Actions = new Dictionary<string, Action<JsonObject, JsonElement?>> { ["read"] = (_, _) => reads++ },
        });
        string SignIn() => machine.Value["signIn"]!.GetValue<string>();

        machine.Send("PENDING");
        machine.Send("PENDING"); // a second read that says pending does not restart the wait
        Assert.Equal(1, clock.Armed);
        clock.Fire();
        Assert.Equal((1, "reading"), (reads, SignIn()));
        machine.Send("PENDING");
        Assert.Equal("waiting", SignIn());
        machine.Send("CLOSED");
        Assert.Equal((0, "still"), (clock.Armed, SignIn()));
    }
}
