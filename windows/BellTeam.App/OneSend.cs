using BellTeam.Core;

namespace BellTeam.App;

// one-send.machine.json: whether one card, sheet or screen is waiting for the answer to a request.
internal sealed class OneSend
{
    private readonly StateMachineRunner machine = new(StateMachines.Load("one-send", typeof(OneSend).Assembly));
    public bool Sending => machine.Value.GetValue<string>() == "sending";
    public void Begin() => machine.Send("SEND");
    public void End() => machine.Send("DONE");
}
