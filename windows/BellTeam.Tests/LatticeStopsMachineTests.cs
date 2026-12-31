using System.Text.Json;
using System.Text.Json.Nodes;
using BellTeam.App;
using BellTeam.Core;

// lattice-stops.machine.json: one wait while unreadable, ended by another read, restarted by the next unreadable answer.
public sealed class LatticeStopsMachineTests
{
    [Fact]
    public void WaitsOnlyWhileUnreadableAndCancelsBeforeReadingAgain()
    {
        var waits = 0; var cancels = 0;
        var machine = new StateMachineRunner(StateMachines.Load("lattice-stops", typeof(LatticeStopsPage).Assembly), new()
        {
            Actions = new Dictionary<string, Action<JsonObject, JsonElement?>> { ["wait"] = (_, _) => waits++, ["cancel"] = (_, _) => cancels++ },
        });
        string Value() => machine.Value.ToJsonString();
        Assert.Equal("\"loading\"", Value());
        machine.Send("CANCEL");
        machine.Send("UNREADABLE");
        Assert.Equal(("{\"retry\":\"waiting\"}", 1, 0), (Value(), waits, cancels));
        machine.Send("CANCEL");
        Assert.Equal(("{\"retry\":\"over\"}", 1, 1), (Value(), waits, cancels));
        machine.Send("UNREADABLE");
        machine.Send("UNREADABLE");
        Assert.Equal(("{\"retry\":\"waiting\"}", 3, 2), (Value(), waits, cancels));
        machine.Send("READY");
        Assert.Equal(("\"ready\"", 3, 3), (Value(), waits, cancels));
        machine.Send("OLD");
        machine.Send("LOGIN");
        Assert.Equal("\"login\"", Value());
    }
}
