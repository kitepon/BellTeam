using System.Reflection;
using System.Text.Json.Nodes;

namespace BellTeam.Linux;

// The machine files beside the code, embedded in whichever app compiles it: the running code and the diagram read the same file.
internal static class LinuxMachines
{
    public static JsonNode Load(string name)
    {
        using var stream = typeof(LinuxMachines).Assembly.GetManifestResourceStream(name + ".machine.json") ?? throw new InvalidOperationException($"no machine {name}");
        return JsonNode.Parse(stream)!;
    }
}
