using System.Collections.ObjectModel;
using System.Collections.Specialized;

namespace BellTeam.Core;

// F5: the list draws only the newest rows of Workspace.Messages (building every row of a 1,000-row page froze the UI for seconds). The prefetch loop (Fill rule) grows the window by one
// step when less than the margin is drawn above the view, before it asks the server for an older page; the view keeps its anchored row still while rows land above. Shared by Windows, Linux and Android.
public sealed class MessageWindow : ObservableCollection<MessageItem>
{
    public const int Step = 5;
    // F96: a row farther than this from the newest one is drawn with its neighbours only, not with every row after it.
    public const int Reach = 40;
    private readonly ObservableCollection<MessageItem> source;
    private int size = Step;
    // message-window.machine.json: the end the drawn rows reach (tail or range) and whether the reader is at the newest row.
    private readonly StateMachineRunner machine = new(StateMachines.Load("message-window"));
    private bool Ranged => machine.Value["end"]!.GetValue<string>() == "range";
    private bool Following => machine.Value["reader"]!.GetValue<string>() == "following";
    public MessageWindow(ObservableCollection<MessageItem> source)
    {
        this.source = source;
        sourceChanged = (_, _) => { if (source.Count == 0) Reset(); Sync(); };
        source.CollectionChanged += sourceChanged;
        Sync();
    }
    private readonly NotifyCollectionChangedEventHandler sourceChanged;
    // The window that shows this list is replaced on a language switch; the old list must stop following the shared source.
    public void Detach() => source.CollectionChanged -= sourceChanged;
    // Held rows above the first drawn one.
    public bool HasHidden => Count > 0 && source.IndexOf(this[0]) > 0;
    // Range only: held rows below the last drawn one, so the bottom of the view is not the newest end.
    public bool HasNewer => Ranged;
    public void Grow()
    {
        if (Ranged && Bounds() is var (first, last)) Draw(Math.Max(0, first - Step), last + 1);
        else { size = Math.Max(size, Count) + Step; Sync(); }
    }
    public void GrowNewer()
    {
        if (!Ranged || Bounds() is not var (first, last)) return;
        var end = last + 1 + Step;
        if (end < source.Count) { Draw(first, end); return; }
        // Reached the newest row: a tail window from the same top row, so nothing above the view is dropped.
        machine.Send("TAIL"); size = source.Count - first; Sync();
    }
    // "Latest", sending and opening: leave a range for the newest rows.
    public void ShowNewest() { if (!Ranged) return; Reset(); Sync(); }
    // False while the reader is away from the newest row: arriving rows then never drop the rows at the top. True again trims back to the newest rows.
    public void SetFollowing(bool value) { if (Following == value) return; machine.Send(value ? "FOLLOW" : "LEAVE"); Sync(); }
    // The window holds at least this row.
    public void Include(MessageItem item)
    {
        var at = source.IndexOf(item);
        if (at < 0 || Contains(item)) return;
        if (source.Count - at <= Reach)
        {
            size = Ranged ? source.Count - at + Step : source.Count - at;
            machine.Send("TAIL"); Sync();
        }
        else { machine.Send("RANGE"); Draw(Math.Max(0, at - Step), at + 2 * Step + 1); }
    }

    private void Reset() { machine.Send("TAIL"); machine.Send("FOLLOW"); size = Step; }

    // The source places of the first and the last drawn rows it still holds.
    private (int First, int Last)? Bounds()
    {
        var first = -1; for (var at = 0; at < Count && first < 0; at++) first = source.IndexOf(this[at]);
        if (first < 0) return null;
        var last = -1; for (var at = Count - 1; last < 0; at--) last = source.IndexOf(this[at]);
        return (first, last);
    }

    private void Sync()
    {
        if (Ranged)
        {
            if (Bounds() is not var (first, last)) Reset();
            else if (last < source.Count - 1) { Draw(first, last + 1); return; }
            else { machine.Send("TAIL"); size = source.Count - first; }
        }
        var start = Math.Max(0, source.Count - size);
        // The first drawn row the source still holds stays drawn while the reader is away from the newest end.
        if (!Following) foreach (var row in this) if (source.IndexOf(row) is >= 0 and var top) { start = Math.Min(start, top); break; }
        Draw(start, source.Count);
    }

    // Draws source[start, end); both lists hold the same row objects in the same order, so a merge by reference is enough.
    private void Draw(int start, int end)
    {
        var want = end - start;
        for (var at = 0; at < want; at++)
        {
            var item = source[start + at];
            if (at < Count && ReferenceEquals(this[at], item)) continue;
            var found = -1; for (var next = at + 1; next < Count; next++) if (ReferenceEquals(this[next], item)) { found = next; break; }
            if (found < 0) Insert(at, item); else for (var drop = found - at; drop > 0; drop--) RemoveAt(at);
        }
        while (Count > want) RemoveAt(Count - 1);
    }
}
