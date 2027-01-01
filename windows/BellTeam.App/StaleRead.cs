using BellTeam.Core;

namespace BellTeam.App;

// stale-read.machine.json: whether the last request failed and the screen waits for a good one.
internal sealed class StaleRead
{
    private readonly StateMachineRunner machine = new(StateMachines.Load("stale-read", typeof(StaleRead).Assembly));
    public bool Stale => machine.Value.GetValue<string>() == "stale";
    public void Set(bool failed) => machine.Send(failed ? "FAIL" : "OK");
}
