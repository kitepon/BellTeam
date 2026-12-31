using System.Text.Json.Nodes;

namespace BellTeam.Core;

// The machine files of this library are embedded in it: the running code and the diagram read the same file.
internal static class StateMachines
{
    public static JsonNode Load(string name, System.Reflection.Assembly? owner = null)
    {
        using var stream = (owner ?? typeof(StateMachines).Assembly).GetManifestResourceStream(name + ".machine.json") ?? throw new InvalidOperationException($"no machine {name}");
        return JsonNode.Parse(stream)!;
    }
}

// Timers that fire where they were set: the apps' UI thread, so an action may touch what the screen reads.
internal sealed class ContextClock : IStateMachineClock
{
    public long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public IDisposable SetTimer(Action run, long milliseconds)
    {
        var context = SynchronizationContext.Current;
        return new Timer(_ => { if (context is null) run(); else context.Post(_ => run(), null); }, null, milliseconds, Timeout.Infinite);
    }
}
