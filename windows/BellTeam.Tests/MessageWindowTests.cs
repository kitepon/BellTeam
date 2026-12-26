using System.Collections.ObjectModel;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Tests;

// F5: the list draws only the newest rows; the window follows the held list by reference.
public sealed class MessageWindowTests
{
    private static MessageItem Row(int index) => new(new TimelineMessage { Id = "m" + index, At = DateTimeOffset.UnixEpoch });
    private static string[] Ids(IEnumerable<MessageItem> rows) => rows.Select(row => row.Message.Id).ToArray();

    [Fact]
    public void ShowsOnlyTheNewestStepAndGrowsByOneStep()
    {
        var source = new ObservableCollection<MessageItem>(Enumerable.Range(0, 100).Select(Row));
        var window = new MessageWindow(source);
        Assert.Equal(MessageWindow.Step, window.Count); Assert.True(window.HasHidden);
        Assert.Equal(Ids(source.TakeLast(MessageWindow.Step)), Ids(window));
        window.Grow();
        Assert.Equal(Ids(source.TakeLast(2 * MessageWindow.Step)), Ids(window));
    }

    [Fact]
    public void FollowsAppendsOlderRowsAndReplacements()
    {
        var source = new ObservableCollection<MessageItem>(Enumerable.Range(0, 30).Select(Row));
        var window = new MessageWindow(source);
        source.Add(Row(30)); Assert.Equal(Ids(source.TakeLast(MessageWindow.Step)), Ids(window));
        foreach (var older in Enumerable.Range(100, 50).Select(Row).Reverse()) source.Insert(0, older);
        Assert.Equal(Ids(source.TakeLast(MessageWindow.Step)), Ids(window));
        source[^3] = Row(99); Assert.Equal(Ids(source.TakeLast(MessageWindow.Step)), Ids(window));
        source.Clear(); Assert.Empty(window);
        source.Add(Row(1)); Assert.False(window.HasHidden);
    }

    [Fact]
    public void KeepsItsTopRowWhileNotFollowingAndTrimsWhenFollowingAgain()
    {
        var source = new ObservableCollection<MessageItem>(Enumerable.Range(0, 30).Select(Row));
        var window = new MessageWindow(source);
        window.SetFollowing(false);
        var top = window[0];
        foreach (var index in Enumerable.Range(30, 8)) source.Add(Row(index));
        Assert.Same(top, window[0]); Assert.Equal(Ids(source.Skip(source.IndexOf(top))), Ids(window));
        var drawn = window.Count; window.Grow(); Assert.Equal(drawn + MessageWindow.Step, window.Count);
        window.SetFollowing(true);
        foreach (var index in Enumerable.Range(38, 8)) source.Add(Row(index));
        Assert.Equal(Ids(source.TakeLast(drawn + MessageWindow.Step)), Ids(window));
        while (source.Count > 0) source.RemoveAt(0);
        foreach (var index in Enumerable.Range(100, 30)) source.Add(Row(index));
        Assert.Equal(Ids(source.TakeLast(MessageWindow.Step)), Ids(window));
    }

    [Fact]
    public void IncludeDrawsAHiddenRow()
    {
        var source = new ObservableCollection<MessageItem>(Enumerable.Range(0, 100).Select(Row));
        var window = new MessageWindow(source);
        window.Include(source[10]);
        Assert.Contains(source[10], window); Assert.Equal(Ids(source.Skip(10)), Ids(window));
    }
}
