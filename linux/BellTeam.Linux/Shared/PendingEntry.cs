using System.Text.Json.Nodes;
using BellTeam.Core;

namespace BellTeam.Linux;

// pending-entry.machine.json: the two records that wait for a body connection, the parent's signed add (pending-add.json) and, on Android, the parent start (start-parent). The files are the saved state.
internal sealed class PendingEntry(string folder)
{
    public string AddPath => Path.Combine(folder, "pending-add.json");
    public string StartPath => Path.Combine(folder, "start-parent");

    // add: the JSON of the signed add, given with ADDED.
    public void Send(string type, string? add = null)
    {
        var started = File.Exists(StartPath);
        var machine = new StateMachineRunner(LinuxMachines.Load("pending-entry"), new()
        {
            Saved = new JsonObject
            {
                ["id"] = "linux-pending-entry",
                ["version"] = "1",
                ["value"] = new JsonObject { ["add"] = File.Exists(AddPath) ? "kept" : "none", ["start"] = started ? "asked" : "none" },
                ["timers"] = new JsonArray(),
            },
        });
        machine.Send(type);
        var value = machine.Value;
        Keep(AddPath, (string)value["add"]! == "kept", add);
        Keep(StartPath, (string)value["start"]! == "asked", started ? null : "");
    }

    private void Keep(string path, bool wanted, string? content)
    {
        if (!wanted) { if (File.Exists(path)) File.Delete(path); }
        else if (content is not null) { Directory.CreateDirectory(folder); File.WriteAllText(path, content); }
    }
}
