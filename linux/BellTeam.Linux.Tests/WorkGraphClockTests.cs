using System.Text.Json;
using Avalonia;
using BellTeam.Core;

namespace BellTeam.Linux;

// work-graph behavior-spec.md "Clock and frame rate".
public sealed class WorkGraphClockTests
{
    [Fact]
    public Task TheClockStopsWhenNothingMovesAndAChangeWakesIt() => Ui.Run(async () =>
    {
        var time = 100.0;
        var canvas = new WorkGraphCanvas(clock: () => time);
        canvas.Measure(new Size(800, 600)); canvas.Arrange(new Rect(0, 0, 800, 600));
        canvas.Run((_, token) => Quiet(token));
        for (var wait = 0; wait < 100 && canvas.Model.Connection != WorkGraphConnection.Live; wait++) await Task.Delay(10);
        Assert.Equal(WorkGraphClock.Moving, canvas.Pace);
        void Run(int seconds) { for (var frame = 0; frame < seconds * 30; frame++) canvas.Frame(time += 1.0 / 30); }
        Run(9);
        Assert.Equal(WorkGraphClock.Working, canvas.Pace);
        canvas.MoveTo(new(1, 1)); // a hover draws once more
        Assert.Equal(WorkGraphClock.Moving, canvas.Pace);
        Run(1);
        Assert.Equal(WorkGraphClock.Working, canvas.Pace);
        canvas.Model.Apply(new WorkGraphSnapshot("e", 2, [], [new("a", "ハル", "violet", "", "linked", null)], []), time);
        Assert.Equal(WorkGraphClock.Moving, canvas.Pace);
        Run(9);
        Assert.Equal(WorkGraphClock.Still, canvas.Pace);
        canvas.Stop();
        Assert.Equal(WorkGraphClock.Still, canvas.Pace);
    });

    private static async IAsyncEnumerable<WorkGraphEvent> Quiet([System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken token)
    {
        yield return new("snapshot", JsonDocument.Parse("""{"epoch":"e","version":1,"degraded":[],"nodes":[{"botId":"a","name":"A","color":"rose","avatarVersion":"","state":"working","activeSince":null}],"edges":[]}""").RootElement.Clone());
        await Task.Delay(Timeout.Infinite, token);
    }
}
