namespace BellTeam.Core;

// conversation/clone-chat.md "Apps": the naming and seat rules of the Owner's chat with clones, shared by Windows, Linux and Android.
public static class CloneChat
{
    public const string Main = "main";

    public static string Name(string botName, int? number) => number is { } n ? CoreStrings.CloneChat_Name(botName, n) : CoreStrings.CloneChat_NameUnnumbered(botName);
    public static string TabLabel(int? number) => number is { } n ? CoreStrings.CloneChat_Tab(n) : CoreStrings.CloneChat_TabUnnumbered;
    public static string Address(string botId, string cloneId) => botId + "#" + cloneId;

    // A clone seat on this log's own Bot: a received peer row from another Bot's clone (or a sent one to it) does not count.
    public static bool HasOwnCloneSeat(TimelineMessage message)
        => message.FromSeat?.IsClone == true && !(message.Kind == "peer" && message.Direction == "received")
        || message.ToSeat?.IsClone == true && !(message.Kind == "peer" && message.Direction == "sent");

    // clone-chat.md "Speaker name": the server's names are Japanese, so a clone is named here from the member's name in the list.
    // Null: not a clone's, or the member is not known — the caller draws the server's name.
    // A message, interim or received peer row written by a clone. A room row also carries the plain name of its own Bot.
    public static string? Sender(TimelineMessage message, Func<string, string?> memberName)
    {
        if (message.FromSeat is not { IsClone: true } from) return null;
        if (message.Kind == "peer" ? message.Direction != "received" : message.IsOutgoing) return null;
        if ((message.Kind == "peer" ? message.Peer : message.Sender?.Id) is not { } id) return null;
        var name = memberName(id) ?? (message.Bot is { } bot && bot.Id == id ? bot.Name : null);
        return name is null ? null : Name(name, from.Number);
    }
    public static string? Marked(CloneMark? mark, Func<string, string?> memberName)
        => mark is not null && memberName(mark.MemberId) is { } name ? Name(name, mark.Number) : null;

    // The speaker header of a 1-on-1 row while clones are shown. Null: the row has no header (the Owner's own row to the main seat, a peer row).
    public static string? Speaker(TimelineMessage message, string botName)
    {
        if (message.Kind == "peer") return null;
        if (message.IsOutgoing) return message.ToSeat is { IsClone: true } to ? ReplyTarget.RoomRowTo(Name(botName, to.Number)) : null;
        return message.FromSeat is { IsClone: true } from ? Name(botName, from.Number) : botName;
    }
}

// One tab above the 1-on-1 log. Seat null is All; it filters the log and sets where the next send goes.
public sealed record ChatSeatTab(string? Seat, string Label, bool Selected);
