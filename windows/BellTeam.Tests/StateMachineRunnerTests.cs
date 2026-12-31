using System.IO;
using System.Text.Json;
using System.Text.Json.Nodes;
using BellTeam.Core;

namespace BellTeam.Tests;

// The same cases as test/diagrams-runner.test.mjs; the traces are read from the one file all languages share.
public class StateMachineRunnerTests
{
    // A clock the test moves by hand; timers that are due fire in order of time, then of setting.
    private sealed class FakeClock : IStateMachineClock
    {
        private sealed class Waiting(FakeClock clock, Action run, long at) : IDisposable
        {
            public Action Run => run;
            public long At => at;
            public void Dispose() => clock.waiting.Remove(this);
        }
        private readonly List<Waiting> waiting = [];
        public long Now { get; private set; }
        public IDisposable SetTimer(Action run, long milliseconds)
        {
            var timer = new Waiting(this, run, Now + milliseconds);
            waiting.Add(timer);
            return timer;
        }
        public void Jump(long milliseconds) { waiting.Clear(); Now += milliseconds; } // the process was down
        public void Advance(long milliseconds)
        {
            var end = Now + milliseconds;
            while (waiting.Where(t => t.At <= end).OrderBy(t => t.At).FirstOrDefault() is { } due)
            {
                waiting.Remove(due);
                Now = Math.Max(Now, due.At);
                due.Run();
            }
            Now = end;
        }
    }

    private static JsonArray Traces()
    {
        var dir = AppContext.BaseDirectory;
        while (!File.Exists(Path.Combine(dir, "diagrams", "traces", "traces.json"))) dir = Path.GetDirectoryName(dir)!;
        return JsonNode.Parse(File.ReadAllText(Path.Combine(dir, "diagrams", "traces", "traces.json")))!.AsArray();
    }

    public static TheoryData<int, string> Runs()
    {
        var data = new TheoryData<int, string>();
        var traces = Traces();
        for (var i = 0; i < traces.Count; i++)
            foreach (var key in (string[])["steps", "steps2"])
                if (traces[i]![key] is not null) data.Add(i, key);
        return data;
    }

    [Theory]
    [MemberData(nameof(Runs))]
    public void Trace(int index, string key) => RunTrace(Traces()[index]!.AsObject(), key);

    private static void RunTrace(JsonObject trace, string key)
    {
        var clock = new FakeClock();
        List<string> log = [];
        var definition = trace["def"]!;
        var guards = new Dictionary<string, Func<JsonObject, JsonElement?, bool>>
        {
            ["is"] = (e, p) => (string?)e["by"] == p!.Value.GetProperty("by").GetString(),
            ["good"] = (e, _) => (bool?)e["good"] == true,
        };
        var actions = StateMachineDefinition.Inspect(definition).Actions.ToDictionary(name => name, name => (Action<JsonObject, JsonElement?>)((e, p) =>
            log.Add($"{name}:{(string?)e["by"] ?? "undefined"}{(p is { } v && v.TryGetProperty("n", out var n) ? $":{n}" : "")}")));
        StateMachineRunner Create(JsonNode? saved) => new(definition, new()
        {
            Guards = guards, Actions = actions, Clock = clock, Saved = saved,
            OnSaveRejected = (_, reason) => Assert.Fail(reason),
        });
        var runner = Create(null);
        var steps = trace[key]!.AsArray();
        for (var i = 0; i < steps.Count; i++)
        {
            var step = steps[i]!.AsObject();
            if (step["send"] is JsonObject message) runner.Send((JsonObject)message.DeepClone());
            if (step["advance"] is { } advance) clock.Advance((long)advance);
            if (step["restart"] is { } restart)
            {
                var saved = JsonNode.Parse(runner.Save().ToJsonString());
                runner.Stop();
                clock.Jump((long)restart);
                runner = Create(saved);
            }
            Assert.True(JsonNode.DeepEquals(step["value"], runner.Value), $"step {i} value: {runner.Value.ToJsonString()}");
            if (step["actions"] is JsonArray expected) Assert.Equal(expected.Select(a => (string)a!), log);
            if (step["timers"] is { } timers) Assert.Equal((int)timers, runner.Save()["timers"]!.AsArray().Count);
            log.Clear();
        }
    }

    private static JsonObject Job(string version = "1", long delay = 100) => JsonNode.Parse($$"""
        { "id": "job", "version": "{{version}}", "initial": "idle", "states": {
          "idle": { "on": { "START": { "target": "running" } } },
          "running": { "entry": [{ "type": "launch" }], "after": { "{{delay}}": { "target": "failed" } }, "on": { "DONE": { "target": "idle" } } },
          "failed": { "type": "final" } } }
        """)!.AsObject();

    private static Dictionary<string, Action<JsonObject, JsonElement?>> Launch() => new() { ["launch"] = (_, _) => { } };

    [Fact]
    public void A_definition_outside_the_subset_or_a_name_without_a_function_is_refused_at_start()
    {
        Assert.Contains("action \"launch\" has no function", Assert.Throws<InvalidOperationException>(() => new StateMachineRunner(Job())).Message);
        var wrong = Job();
        wrong["states"]!["idle"]!["invoke"] = new JsonObject { ["src"] = "x" };
        wrong["states"]!["failed"]!["entry"] = new JsonArray(new JsonObject { ["type"] = "xstate.raise" });
        wrong.Remove("version");
        var message = Assert.Throws<InvalidOperationException>(() => new StateMachineRunner(wrong, new() { Actions = Launch() })).Message;
        Assert.Contains("\"invoke\" is not allowed", message);
        Assert.Contains("built-in \"xstate.raise\"", message);
        Assert.Contains("\"version\" is missing", message);
    }

    [Fact]
    public void A_save_that_does_not_fit_starts_at_the_initial_state_and_is_handed_back()
    {
        var clock = new FakeClock();
        var first = new StateMachineRunner(Job(), new() { Actions = Launch(), Clock = clock });
        first.Send("START");
        var good = first.Save();
        Assert.Equal("""{"id":"job","version":"1","value":"running","timers":[{"state":"job.running","delay":100,"dueAt":100}]}""", good.ToJsonString());
        JsonNode With(string key, string json) { var copy = good.DeepClone().AsObject(); copy[key] = JsonNode.Parse(json); return copy; }
        foreach (var saved in new[] { With("id", "\"other\""), With("version", "\"0\""), With("value", "\"gone\""), With("timers", """[{"state":"job.running","delay":7,"dueAt":1}]"""), JsonValue.Create("garbage") })
        {
            List<(JsonNode, string)> rejected = [];
            var runner = new StateMachineRunner(Job(), new() { Actions = Launch(), Clock = clock, Saved = saved, OnSaveRejected = (s, r) => rejected.Add((s, r)) });
            Assert.Equal("idle", (string)runner.Value!);
            Assert.Same(saved, Assert.Single(rejected).Item1);
            Assert.NotEmpty(rejected[0].Item2);
        }
    }

    [Fact]
    public void Migrate_carries_an_old_save_over_and_a_timer_that_is_new_in_this_version_is_armed()
    {
        var clock = new FakeClock();
        var runner = new StateMachineRunner(Job("2", 50), new()
        {
            Actions = Launch(), Clock = clock,
            Saved = JsonNode.Parse("""{"id":"job","version":"1","value":"running","timers":[]}"""),
            Migrate = old => new JsonObject { ["value"] = old["value"]!.DeepClone(), ["timers"] = new JsonArray() },
            OnSaveRejected = (_, reason) => Assert.Fail(reason),
        });
        Assert.Equal("running", (string)runner.Value!);
        clock.Advance(50);
        Assert.Equal("failed", (string)runner.Value!);
    }

    [Fact]
    public void Events_sent_by_actions_keep_their_order_and_a_failing_action_loses_neither_the_state_nor_the_timer()
    {
        var clock = new FakeClock();
        List<string> saves = [];
        StateMachineRunner? runner = null;
        var definition = JsonNode.Parse("""
            { "id": "m", "version": "1", "initial": "a", "states": {
              "a": { "on": { "GO": { "target": "b", "actions": [{ "type": "twice" }] } } },
              "b": { "on": { "ONE": { "target": "c" } } },
              "c": { "on": { "TWO": { "target": "d" } } },
              "d": { "entry": [{ "type": "fail" }], "after": { "10": { "target": "a" } } } } }
            """)!;
        runner = new StateMachineRunner(definition, new()
        {
            Clock = clock,
            OnChange = save => saves.Add((string)save["value"]!),
            Actions = new Dictionary<string, Action<JsonObject, JsonElement?>>
            {
                ["twice"] = (_, _) => { runner!.Send("ONE"); runner.Send("TWO"); },
                ["fail"] = (_, _) => throw new InvalidOperationException("boom"),
            },
        });
        Assert.Equal("boom", Assert.Throws<InvalidOperationException>(() => runner.Send("GO")).Message);
        Assert.Equal("d", (string)runner.Value!);
        Assert.Equal(["a", "b", "c", "d"], saves);
        clock.Advance(10);
        Assert.Equal("a", (string)runner.Value!);
    }

    [Fact]
    public void A_delay_above_the_limit_of_one_timer_does_not_fire_at_once()
    {
        var clock = new FakeClock();
        const long month = 30L * 86_400_000;
        var runner = new StateMachineRunner(Job("1", month), new() { Actions = Launch(), Clock = clock });
        runner.Send("START");
        clock.Advance(month - 1);
        Assert.Equal("running", (string)runner.Value!);
        clock.Advance(1);
        Assert.Equal("failed", (string)runner.Value!);
    }
}
