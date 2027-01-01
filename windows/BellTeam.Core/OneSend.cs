namespace BellTeam.Core;

// one-send.machine.json: whether one card, sheet or screen is waiting for the answer to a request.
public sealed class OneSend
{
    private readonly StateMachineRunner machine = new(StateMachines.Load("one-send"));
    public bool Sending
    {
        get => machine.Value.GetValue<string>() == "sending";
        set => machine.Send(value ? "SEND" : "DONE");
    }
    public void Begin() => Sending = true;
    public void End() => Sending = false;
}
