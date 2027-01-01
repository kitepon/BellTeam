namespace BellTeam.Core;

// stale-read.machine.json: whether the last request failed and the screen waits for a good one.
public sealed class StaleRead
{
    private readonly StateMachineRunner machine = new(StateMachines.Load("stale-read"));
    public bool Stale
    {
        get => machine.Value.GetValue<string>() == "stale";
        set => machine.Send(value ? "FAIL" : "OK");
    }
    public void Set(bool failed) => Stale = failed;
}
