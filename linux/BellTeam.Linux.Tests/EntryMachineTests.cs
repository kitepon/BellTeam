using System.Text.Json;
using System.Text.Json.Nodes;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Linux.Tests;

public class EntryMachineTests
{
    [Fact]
    public void The_two_waiting_records_follow_the_machine_and_survive_a_restart()
    {
        var folder = Path.Combine(Path.GetTempPath(), "bellteam-entry-" + Guid.NewGuid().ToString("N"));
        PendingEntry Entry() => new(folder);   // every call reads the files again, as after a restart
        string Files() => (File.Exists(Entry().AddPath) ? "add " : "") + (File.Exists(Entry().StartPath) ? "start" : "");
        try
        {
            Entry().Send("FORGOTTEN");                          // nothing kept, no folder yet
            Assert.Equal("", Files());
            Entry().Send("PARENT_PRESSED"); Entry().Send("PARENT_PRESSED");
            Assert.Equal("start", Files());
            Entry().Send("ADDED", "first"); Assert.Equal("add ", Files());
            Entry().Send("ADDED", "second"); Assert.Equal("second", File.ReadAllText(Entry().AddPath));
            Entry().Send("PARENT_PRESSED"); Entry().Send("ENTERED");
            Assert.Equal("second", File.ReadAllText(Entry().AddPath));   // ENTERED ends the start only
            Assert.Equal("add ", Files());
            foreach (var end in new[] { "SETTLED", "FORGOTTEN" })
            {
                Entry().Send("ADDED", "add"); Entry().Send("PARENT_PRESSED"); Entry().Send(end);
                Assert.Equal("", Files());
            }
            Entry().Send("ADDED", "bad"); Entry().Send("PARENT_PRESSED"); Entry().Send("UNREADABLE");
            Assert.Equal("start", Files());
        }
        finally { if (Directory.Exists(folder)) Directory.Delete(folder, true); }
    }

    // The Android app has no test project: its machine is run from the repository.
    [Fact]
    public void Back_leaves_the_settings_always_and_the_conversation_only_in_one_column()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (!File.Exists(Path.Combine(directory.FullName, "android/BellTeam.Android/phone-detail.machine.json"))) directory = directory.Parent!;
        var wide = false;
        var detail = new StateMachineRunner(JsonNode.Parse(File.ReadAllText(Path.Combine(directory.FullName, "android/BellTeam.Android/phone-detail.machine.json")))!,
            new() { Guards = new Dictionary<string, Func<JsonObject, JsonElement?, bool>> { ["oneColumn"] = (_, _) => !wide } });
        string After(string type) { detail.Send(type); return (string)detail.Value!; }
        Assert.Equal("list", After("BACK"));
        Assert.Equal("conversation", After("CONVERSATION"));
        Assert.Equal("list", After("BACK"));
        wide = true;
        After("CONVERSATION");
        Assert.Equal("conversation", After("BACK"));
        Assert.Equal("settings", After("SETTINGS"));
        Assert.Equal("list", After("BACK"));
    }
}
