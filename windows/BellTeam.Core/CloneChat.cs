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

    // The speaker header of a 1-on-1 row while clones are shown. Null: the row has no header (the Owner's own row to the main seat, a peer row).
    public static string? Speaker(TimelineMessage message, string botName)
    {
        if (message.Kind == "peer") return null;
        if (message.IsOutgoing) return message.ToSeat is { IsClone: true } to ? ReplyTarget.RoomRowTo(Name(botName, to.Number)) : null;
        return message.FromSeat is { IsClone: true } from ? message.Sender?.Name ?? Name(botName, from.Number) : botName;
    }
}

// One tab above the 1-on-1 log. Seat null is All; it filters the log and sets where the next send goes.
public sealed record ChatSeatTab(string? Seat, string Label, bool Selected);
