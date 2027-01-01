using System.Text.Json;
using System.Text.Json.Nodes;
using BellTeam.Core;

namespace BellTeam.Tests;

// startup-retry.machine.json: one retry waits at a time; scheduling again or cancelling drops the earlier wait.
public class StartupRetryMachineTests
{
    [Fact]
    public void OneWaitAtATime()
    {
        var steps = new List<string>();
        var machine = new StateMachineRunner(StateMachines.Load("startup-retry", typeof(BellTeam.App.MainWindow).Assembly), new()
        {
            Actions = new Dictionary<string, Action<JsonObject, JsonElement?>> { ["wait"] = (_, _) => steps.Add("wait"), ["cancel"] = (_, _) => steps.Add("cancel") },
        });
        machine.Send("CANCEL");
        machine.Send("SCHEDULE");
        machine.Send("SCHEDULE");
        machine.Send("DUE");
        Assert.Equal(["wait", "cancel", "wait", "cancel"], steps);
        Assert.Equal("idle", machine.Value.GetValue<string>());
    }
}
