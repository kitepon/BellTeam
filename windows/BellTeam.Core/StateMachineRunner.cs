using System.Text.Json;
using System.Text.Json.Nodes;
using XState;
using XState.Json;
using XState.Persistence;

namespace BellTeam.Core;

// The C# form of src/diagrams/runner.mjs: XState decides the next state, this runner owns the timers, so a restart continues them.
// Contract: docs/architecture/modules/diagrams/README.md, "Public contract"; the traces in diagrams/traces must pass in every language.
// Only JsonNode/JsonElement are used, never reflection serialization, so a trimmed Android Release build keeps working.

public interface IStateMachineClock
{
    long Now { get; }
    IDisposable SetTimer(Action run, long milliseconds);
}

public sealed class StateMachineOptions
{
    public IReadOnlyDictionary<string, Func<JsonObject, JsonElement?, bool>> Guards { get; init; } = new Dictionary<string, Func<JsonObject, JsonElement?, bool>>();
    public IReadOnlyDictionary<string, Action<JsonObject, JsonElement?>> Actions { get; init; } = new Dictionary<string, Action<JsonObject, JsonElement?>>();
    // Timers of the default clock fire on the thread pool; an app whose actions need its UI thread gives a clock that fires there.
    public IStateMachineClock? Clock { get; init; }
    public JsonNode? Saved { get; init; }
    public Func<JsonNode, JsonNode>? Migrate { get; init; }
    public Action<JsonObject>? OnChange { get; init; }
    public Action<JsonNode, string>? OnSaveRejected { get; init; }
}

public sealed class StateMachineRunner
{
    private sealed class SystemClock : IStateMachineClock
    {
        public long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        public IDisposable SetTimer(Action run, long milliseconds) => new System.Threading.Timer(_ => run(), null, milliseconds, Timeout.Infinite);
    }

    private sealed class Armed
    {
        public required string State;
        public required long Delay;
        public required long DueAt;
        public IDisposable? Handle;
    }

    private const long Longest = int.MaxValue; // the same chunk as the JavaScript runner
    private readonly object gate = new();
    private readonly string id, version;
    private readonly StateMachineOptions options;
    private readonly IStateMachineClock clock;
    private readonly StateMachine<JsonElement> machine;
    private readonly List<(string State, long Delay)> afterDelays = [];
    private readonly List<Armed> timers = [];
    private readonly Queue<(JsonObject Event, XState.MachineEvent Input)> queue = new();
    private JsonObject current = new() { ["type"] = "start" };
    private State<JsonElement> state = null!;
    private bool busy, stopped;

    public StateMachineRunner(JsonNode definition, StateMachineOptions? options = null)
    {
        this.options = options ?? new();
        clock = this.options.Clock ?? new SystemClock();
        var found = StateMachineDefinition.Inspect(definition);
        var problems = found.Problems.Select(p => $"{p.At}: {p.Text}")
            .Concat(found.Guards.Where(n => !this.options.Guards.ContainsKey(n)).Select(n => $"guard \"{n}\" has no function"))
            .Concat(found.Actions.Where(n => !this.options.Actions.ContainsKey(n)).Select(n => $"action \"{n}\" has no function"))
            .ToList();
        var root = definition as JsonObject;
        if (problems.Count > 0) throw new InvalidOperationException($"State machine {root?["id"]}: {string.Join("; ", problems)}");
        id = (string)root!["id"]!;
        version = (string)root["version"]!;
        var implementations = new MachineImplementations<JsonElement>();
        foreach (var name in found.Guards) implementations.Guard(name, args => this.options.Guards[name](current, args.Params as JsonElement?));
        // Actions are run by this runner from the effects, by name.
        foreach (var name in found.Actions) implementations.Action(name, _ => { });
        machine = MachineConfig.FromJson(root.ToJsonString(), implementations);
        CollectDelays(root, "");

        lock (gate)
        {
            if (this.options.Saved is not { } saved) { Start(); return; }
            try { Restore(saved); }
            catch (Exception error)
            {
                Start();
                this.options.OnSaveRejected?.Invoke(saved, error.Message);
            }
        }
    }

    /// <summary>The state: a name, or an object of region to state.</summary>
    public JsonNode Value { get { lock (gate) return ToNode(state.Value); } }

    public void Send(string type) => Send(new JsonObject { ["type"] = type });

    public void Send(JsonObject message) => Send(message, new NamedEvent((string)message["type"]!, null));

    /// <summary>What the module stores: {id, version, value, timers: [{state, delay, dueAt}]}.</summary>
    public JsonObject Save()
    {
        lock (gate) return new JsonObject
        {
            ["id"] = id,
            ["version"] = version,
            ["value"] = ToNode(state.Value),
            ["timers"] = new JsonArray(timers.Select(t => (JsonNode)new JsonObject { ["state"] = t.State, ["delay"] = t.Delay, ["dueAt"] = t.DueAt }).ToArray()),
        };
    }

    public void Stop()
    {
        lock (gate)
        {
            stopped = true;
            foreach (var timer in timers) timer.Handle?.Dispose();
            timers.Clear();
        }
    }

    private void Send(JsonObject message, XState.MachineEvent input)
    {
        lock (gate)
        {
            if (stopped) return;
            queue.Enqueue((message, input));
            if (!busy) Drain([]);
        }
    }

    private void Start()
    {
        List<Exception> errors = [];
        current = new JsonObject { ["type"] = "start" };
        busy = true;
        var (next, effects) = machine.GetInitialState();
        try { Apply(next, effects, errors); }
        catch { busy = false; throw; }
        Drain(errors);
    }

    // One event at a time: an event sent by an action waits until the step it came from is complete.
    private void Drain(List<Exception> errors)
    {
        busy = true;
        try
        {
            while (queue.Count > 0 && !stopped)
            {
                var (message, input) = queue.Dequeue();
                current = message;
                var result = machine.Transition(state, input);
                Apply(result.State, result.Effects, errors);
            }
        }
        finally { busy = false; queue.Clear(); }
        if (errors.Count > 0) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(errors[0]);
    }

    // Every effect runs and the state is saved before an error of an action is thrown: a failing action must not lose a timer.
    private void Apply(State<JsonElement> next, IEnumerable<Effect> effects, List<Exception> errors)
    {
        state = next;
        foreach (var effect in effects)
        {
            switch (effect)
            {
                case RaiseEffect { Event: AfterEvent after }:
                    var delay = DelayOf(after);
                    Arm(after.StateId, delay, clock.Now + delay);
                    break;
                case CancelEffect { Key: TimerKey.ByEvent { Event: AfterEvent cancelled } }:
                    Disarm(cancelled.StateId, DelayOf(cancelled));
                    break;
                case ActionEffect action:
                    try { options.Actions[action.Type!](current, action.Params as JsonElement?); }
                    catch (Exception error) { errors.Add(error); }
                    break;
            }
        }
        options.OnChange?.Invoke(Save());
    }

    private static long DelayOf(AfterEvent after) => Convert.ToInt64(after.Delay, System.Globalization.CultureInfo.InvariantCulture);

    private void Arm(string node, long delay, long dueAt)
    {
        Disarm(node, delay);
        var timer = new Armed { State = node, Delay = delay, DueAt = dueAt };
        timers.Add(timer);
        Wait(timer);
    }

    private void Wait(Armed timer)
    {
        var left = Math.Max(0, timer.DueAt - clock.Now);
        timer.Handle = clock.SetTimer(() => Elapsed(timer, last: left <= Longest), Math.Min(left, Longest));
    }

    private void Elapsed(Armed timer, bool last)
    {
        lock (gate)
        {
            if (!timers.Contains(timer)) return; // cancelled while the callback was on its way
            timer.Handle?.Dispose();
            if (!last) { Wait(timer); return; }
            timers.Remove(timer);
            Send(new JsonObject { ["type"] = "after", ["state"] = timer.State, ["delay"] = timer.Delay },
                new TimerEvent(new TimerKey.ByEvent(After(timer.State, timer.Delay))));
        }
    }

    private void Disarm(string node, long delay)
    {
        var index = timers.FindIndex(t => t.State == node && t.Delay == delay);
        if (index < 0) return;
        timers[index].Handle?.Dispose();
        timers.RemoveAt(index);
    }

    // XState for .NET keeps the delay as the key text of "after".
    private static AfterEvent After(string node, long delay) => new(delay.ToString(System.Globalization.CultureInfo.InvariantCulture), node);

    private void CollectDelays(JsonObject node, string path)
    {
        var nodeId = (string?)node["id"] ?? (path.Length == 0 ? id : $"{id}.{path}");
        if (node["after"] is JsonObject after)
            foreach (var (delay, _) in after) afterDelays.Add((nodeId, long.Parse(delay, System.Globalization.CultureInfo.InvariantCulture)));
        if (node["states"] is JsonObject states)
            foreach (var (name, child) in states) CollectDelays((JsonObject)child!, path.Length == 0 ? name : $"{path}.{name}");
    }

    private void Restore(JsonNode saved)
    {
        var savedId = (saved as JsonObject)?["id"]?.ToString();
        if (savedId != id) throw new InvalidOperationException($"saved for machine \"{savedId}\"");
        var savedVersion = saved["version"]?.ToString();
        var migrated = savedVersion != version;
        if (migrated && options.Migrate is null) throw new InvalidOperationException($"saved by version \"{savedVersion}\", and there is no migrate");
        var use = migrated ? options.Migrate!(saved) : saved;

        // The package restores only its own snapshot form, so ours is put into it.
        var empty = machine.Persist(machine.GetInitialState().State) with { Status = "active", Value = FromNode(use["value"]), Timers = [] };
        var known = machine.Restore(empty).State.Configuration.ToHashSet();
        var active = afterDelays.Where(a => known.Contains(a.State)).ToList();

        var wanted = use["timers"]!.AsArray().Select(t => (State: (string)t!["state"]!, Delay: (long)t["delay"]!, DueAt: (long)t["dueAt"]!)).ToList();
        if (wanted.Any(t => !active.Contains((t.State, t.Delay)))) throw new InvalidOperationException("a saved timer does not exist in its state");
        // A new version may have given the state a timer the old one did not have; without it the state could last for ever.
        if (migrated)
            wanted.AddRange(active.Where(a => !wanted.Any(t => t.State == a.State && t.Delay == a.Delay)).Select(a => (a.State, a.Delay, clock.Now + a.Delay)).ToList());

        state = machine.Restore(empty with
        {
            Timers = [.. wanted.Select(t => new PersistedTimer { Type = "@xstate.raise", DelayMs = t.Delay, Event = After(t.State, t.Delay) })],
        }).State;
        foreach (var timer in wanted.OrderBy(t => t.DueAt)) Arm(timer.State, timer.Delay, timer.DueAt);
    }

    private static JsonNode ToNode(object? value) => value switch
    {
        string name => JsonValue.Create(name),
        IEnumerable<KeyValuePair<string, object>> regions => new JsonObject(regions.Select(r => KeyValuePair.Create(r.Key, (JsonNode?)ToNode(r.Value)))),
        _ => throw new InvalidOperationException($"unknown state value {value?.GetType()}"),
    };

    private static object FromNode(JsonNode? value) => value switch
    {
        JsonObject regions => regions.ToDictionary(r => r.Key, r => FromNode(r.Value)),
        JsonValue name when name.TryGetValue<string>(out var text) => text,
        _ => throw new InvalidOperationException("the saved value is not a state"),
    };
}
