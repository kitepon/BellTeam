using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace BellTeam.Core;

// The C# form of src/diagrams/definition.mjs: the portable subset of XState that every runner understands.
public static partial class StateMachineDefinition
{
    public sealed record Problem(string At, string Text);
    public sealed record Inspection(IReadOnlyList<Problem> Problems, IReadOnlyList<string> Guards, IReadOnlyList<string> Actions);

    private static readonly HashSet<string> StateKeys = ["id", "initial", "states", "type", "on", "always", "after", "onDone", "entry", "exit", "tags", "description"];
    private static readonly HashSet<string> TransitionKeys = ["target", "guard", "actions", "reenter", "description"];

    [GeneratedRegex(@"^@?xstate\.")]
    private static partial Regex BuiltIn();

    public static Inspection Inspect(JsonNode? definition)
    {
        List<Problem> problems = [];
        List<string> guards = [], actions = [];
        void Bad(string at, string text) => problems.Add(new(at.Length == 0 ? "(root)" : at, text));
        static IEnumerable<JsonNode?> AsList(JsonNode? value) => value is JsonArray list ? list : new[] { value };
        static bool IsText(JsonNode? value) => value?.GetValueKind() == JsonValueKind.String;

        void Named(JsonNode? value, string at, List<string> names)
        {
            if (value is not JsonObject named || !IsText(named["type"])) { Bad(at, "must be written as { \"type\": \"name\", \"params\": { } }"); return; }
            foreach (var (key, _) in named) if (key is not ("type" or "params")) Bad(at, $"\"{key}\" is not allowed; use type and params");
            var type = (string)named["type"]!;
            if (BuiltIn().IsMatch(type)) { Bad(at, $"the built-in \"{type}\" is not allowed"); return; }
            if (!names.Contains(type)) names.Add(type);
        }

        void Transitions(JsonNode? value, string at)
        {
            foreach (var item in AsList(value))
            {
                if (item is not JsonObject transition) { Bad(at, "a transition is an object, for example { \"target\": \"idle\" }"); continue; }
                foreach (var (key, _) in transition) if (!TransitionKeys.Contains(key)) Bad(at, $"\"{key}\" is not allowed in a transition");
                if (transition.ContainsKey("target") && !IsText(transition["target"])) Bad(at, "target is one state name");
                if (transition.ContainsKey("guard")) Named(transition["guard"], $"{at} guard", guards);
                if (transition.ContainsKey("actions")) foreach (var action in AsList(transition["actions"])) Named(action, $"{at} actions", actions);
            }
        }

        void State(JsonNode? value, string at)
        {
            if (value is not JsonObject node) { Bad(at, "a state is an object"); return; }
            foreach (var (key, _) in node) if (!StateKeys.Contains(key) && !(key == "version" && at.Length == 0)) Bad(at, $"\"{key}\" is not allowed");
            var type = node["type"];
            if (node.ContainsKey("type") && !(IsText(type) && (string)type! is "parallel" or "final")) Bad(at, "type is \"parallel\" or \"final\"");
            var parallel = IsText(type) && (string)type! == "parallel";
            if (node["states"] is not null && !parallel && !IsText(node["initial"])) Bad(at, "a state with states needs \"initial\"");
            if (node.ContainsKey("onDone") && node["states"] is null) Bad(at, "onDone needs a state with states");
            if (node.ContainsKey("tags") && !(node["tags"] is JsonArray tags && tags.All(IsText))) Bad(at, "tags is a list of names");
            foreach (var key in (string[])["entry", "exit"])
                if (node.ContainsKey(key)) foreach (var action in AsList(node[key])) Named(action, $"{at} {key}".Trim(), actions);
            if (node["on"] is JsonObject on) foreach (var (name, transition) in on) Transitions(transition, $"{at} on {name}".Trim());
            if (node["after"] is JsonObject after)
                foreach (var (delay, transition) in after)
                {
                    if (delay.Length == 0 || !delay.All(char.IsAsciiDigit)) Bad(at, $"after \"{delay}\": the delay is a whole number of milliseconds");
                    Transitions(transition, $"{at} after {delay}".Trim());
                }
            if (node.ContainsKey("always")) Transitions(node["always"], $"{at} always".Trim());
            if (node.ContainsKey("onDone")) Transitions(node["onDone"], $"{at} onDone".Trim());
            if (node["states"] is JsonObject states) foreach (var (name, child) in states) State(child, at.Length == 0 ? name : $"{at}.{name}");
        }

        if (definition is not JsonObject root) { Bad("", "the definition is a JSON object"); return new(problems, [], []); }
        foreach (var key in (string[])["id", "version"]) if (!IsText(root[key]) || ((string)root[key]!).Length == 0) Bad("", $"\"{key}\" is missing");
        if (root["states"] is not JsonObject) Bad("", "\"states\" is missing");
        State(root, "");
        return new(problems, guards, actions);
    }
}
