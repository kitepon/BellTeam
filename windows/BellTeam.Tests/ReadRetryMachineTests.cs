using BellTeam.App;

namespace BellTeam.Tests;

// read-retry.machine.json through ReadRetry: one wait at a time, and none after Cancel.
public class ReadRetryMachineTests
{
    [Fact]
    public async Task OneWaitAtATimeAndNoneAfterCancel()
    {
        var waits = new List<TaskCompletionSource>();
        var reads = new List<string>();
        var retry = new ReadRetry((_, stop) =>
        {
            var wait = new TaskCompletionSource();
            stop.Register(() => wait.TrySetCanceled(stop));
            waits.Add(wait);
            return wait.Task;
        }, CancellationToken.None);
        Func<Task> Read(string name) => () => { reads.Add(name); return Task.CompletedTask; };

        retry.Schedule(0, Read("first"));
        retry.Schedule(1, Read("second"));
        Assert.True(waits[0].Task.IsCanceled);
        waits[1].SetResult();
        retry.Schedule(2, Read("third"));
        retry.Cancel();
        Assert.True(waits[2].Task.IsCanceled);
        for (var turn = 0; turn < 100 && reads.Count == 0; turn++) await Task.Delay(10);
        Assert.Equal(["second"], reads);
    }
}
