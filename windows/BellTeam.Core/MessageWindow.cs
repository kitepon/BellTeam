using System.Collections.ObjectModel;
using System.Collections.Specialized;

namespace BellTeam.Core;

// F5: the list draws only the newest rows of Workspace.Messages (building every row of a 1,000-row page froze the UI for seconds). The prefetch loop (Fill rule) grows the window by one
// step when less than the margin is drawn above the view, before it asks the server for an older page; the view keeps its anchored row still while rows land above. Shared by Windows, Linux and Android.
public sealed class MessageWindow : ObservableCollection<MessageItem>
{
    public const int Step = 5;
    private readonly ObservableCollection<MessageItem> source;
    private int size = Step;
    private bool following = true;
    public MessageWindow(ObservableCollection<MessageItem> source)
    {
        this.source = source;
        sourceChanged = (_, _) => { if (source.Count == 0) { size = Step; following = true; } Sync(); };
        source.CollectionChanged += sourceChanged;
        Sync();
    }
    private readonly NotifyCollectionChangedEventHandler sourceChanged;
    // The window that shows this list is replaced on a language switch; the old list must stop following the shared source.
    public void Detach() => source.CollectionChanged -= sourceChanged;
    public bool HasHidden => source.Count > Count;
    public void Grow() { size = Math.Max(size, Count) + Step; Sync(); }
    // False while the reader is away from the newest row: arriving rows then never drop the rows at the top. True again trims back to the newest rows.
    public void SetFollowing(bool value) { if (following == value) return; following = value; Sync(); }
    // The window holds at least this row.
    public void Include(MessageItem item) { var at = source.IndexOf(item); if (at >= 0 && source.Count - at > size) { size = source.Count - at; Sync(); } }

    // The window is the last `size` rows (and, while not following, everything from its current top row); both lists hold the same row objects in the same order, so a merge by reference is enough.
    private void Sync()
    {
        var start = Math.Max(0, source.Count - size);
        // The first drawn row the source still holds stays drawn while the reader is away from the newest end.
        if (!following) foreach (var row in this) if (source.IndexOf(row) is >= 0 and var top) { start = Math.Min(start, top); break; }
        var want = source.Count - start;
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
