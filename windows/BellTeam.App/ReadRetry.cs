using System.Text.Json;
using System.Text.Json.Nodes;
using BellTeam.Core;

namespace BellTeam.App;

// read-retry.machine.json: the one wait before a settings page reads again by itself.
internal sealed class ReadRetry
{
    private readonly StateMachineRunner machine;
    private readonly Func<int, CancellationToken, Task> delay;
    private readonly CancellationToken page;
    private CancellationTokenSource? wait;
    private int attempt;
    private Func<Task> read = () => Task.CompletedTask;

    public ReadRetry(Func<int, CancellationToken, Task> delay, CancellationToken page)
    {
        this.delay = delay; this.page = page;
        machine = new(StateMachines.Load("read-retry", typeof(ReadRetry).Assembly), new()
        {
            Actions = new Dictionary<string, Action<JsonObject, JsonElement?>>
            {
                ["wait"] = (_, _) => _ = WaitAsync(wait = CancellationTokenSource.CreateLinkedTokenSource(page), attempt, read),
                ["cancel"] = (_, _) => { wait?.Cancel(); wait?.Dispose(); wait = null; },
            },
        });
    }

    public void Schedule(int failedBefore, Func<Task> again) { attempt = failedBefore; read = again; machine.Send("SCHEDULE"); }

    public void Cancel() => machine.Send("CANCEL");

    private async Task WaitAsync(CancellationTokenSource source, int failedBefore, Func<Task> again)
    {
        var token = source.Token;
        try { await delay(failedBefore, token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            if (page.IsCancellationRequested) machine.Send("CANCEL");
            return;
        }
        if (token.IsCancellationRequested) return;
        machine.Send("DUE");
        await again();
    }
}
