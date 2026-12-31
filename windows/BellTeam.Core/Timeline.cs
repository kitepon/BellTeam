using System.Globalization;
using System.Text.Json;

namespace BellTeam.Core;

public sealed record RoomSendLine(string Text, bool Danger);
public sealed record RoomSendView(string Recipients, IReadOnlyList<RoomSendLine> Lines);

public static class Timeline
{
    private static bool Matches(JsonElement value, string key, string expected) =>
        value.ValueKind == JsonValueKind.Object && value.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.String && field.GetString() == expected;

    private static bool AcceptedUnknown(JsonElement value) => Matches(value, "schema", "bellteam.delivery-tracking.v1") && Matches(value, "admission", "accepted") && Matches(value, "completion", "unknown");

    // Mac TimelineMessage.status: a failed routing wins, then the message's own delivery, then the worst per-recipient delivery.
    public static string? DeliveryStatus(TimelineMessage message)
    {
        if (message.Delivery is { } own) return own;
        if (message.Deliveries.ValueKind != JsonValueKind.Array) return null;
        var values = new List<string>();
        foreach (var item in message.Deliveries.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object || !item.TryGetProperty("delivery", out var status) || status.ValueKind != JsonValueKind.String) return null;
            values.Add(status.GetString()!);
        }
        foreach (var worst in new[] { "failed", "running", "queued", "stopped" }) if (values.Contains(worst)) return worst;
        return values.Count == 0 ? null : "delivered";
    }

    // machine-stream.md "Held unfinished rows are re-read": a delivery that can still change.
    public static bool IsUnfinished(TimelineMessage message)
    {
        static bool Open(string? status) => status is "queued" or "dispatching" or "running" or "steered" or "unknown";
        return Open(message.Delivery) || message.Deliveries.ValueKind == JsonValueKind.Array
            && message.Deliveries.EnumerateArray().Any(item => item.ValueKind == JsonValueKind.Object && item.TryGetProperty("delivery", out var status) && status.ValueKind == JsonValueKind.String && Open(status.GetString()));
    }

    public static string StatusText(string? status) => status switch
    {
        "submitting" => CoreStrings.Timeline_StatusText_1, "accepted" => CoreStrings.Timeline_StatusText_2, "queued" => CoreStrings.QueueState_Line_1, "running" => CoreStrings.QueueState_Line_2,
        "stopped" => CoreStrings.Timeline_StatusText_5, "delivered" => CoreStrings.Timeline_StatusText_6, "failed" => CoreStrings.Timeline_StatusText_7, _ => ""
    };

    // rooms.md 一回の送信は一行 / 画面の契約: a folded room row (deliveries[] of 2 or more) names its recipients and, per group, who was not reached. Null: draw the row as before.
    public static RoomSendView? RoomSend(TimelineMessage message)
    {
        if (!message.IsOutgoing || message.Deliveries.ValueKind != JsonValueKind.Array || message.Deliveries.GetArrayLength() < 2) return null;
        var names = new List<string>(); List<string> failed = [], unknown = [], uncompleted = [], stopped = [];
        foreach (var item in message.Deliveries.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object || Text(item, "name") is not { Length: > 0 } name) return null;
            if (item.TryGetProperty("to_seat", out var seat) && Matches(seat, "kind", "clone"))
                name = CloneChat.Name(name, seat.TryGetProperty("number", out var number) && number.ValueKind == JsonValueKind.Number && number.TryGetInt32(out var n) ? n : null);
            names.Add(name);
            var group = Text(item, "delivery") switch
            {
                "failed" => item.TryGetProperty("deliveryTracking", out var tracking) && AcceptedUnknown(tracking) ? uncompleted : failed,
                "unknown" => unknown, "stopped" => stopped, _ => null
            };
            group?.Add(name);
        }
        var separator = CoreStrings.RoomSend_Separator;
        var to = names.Count > 3 ? CoreStrings.RoomSend_Rest(string.Join(separator, names.Take(2)), names.Count - 2) : string.Join(separator, names);
        var lines = new List<RoomSendLine>();
        void Add(List<string> group, Func<object?, string> text, bool danger = false) { if (group.Count != 0) lines.Add(new(text(string.Join(separator, group)), danger)); }
        Add(failed, CoreStrings.RoomSend_NotDelivered, danger: true); Add(unknown, CoreStrings.RoomSend_Unconfirmed);
        Add(uncompleted, CoreStrings.RoomSend_Uncompleted); Add(stopped, CoreStrings.RoomSend_Stopped);
        return new(ReplyTarget.RoomRowTo(to), lines);
    }
    private static string? Text(JsonElement value, string key) => value.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.String ? field.GetString() : null;

    public static string DeliveryLabel(TimelineMessage message)
    {
        // One missed recipient must not read as a failure for everyone: the lines under the bubble replace the overall status.
        if (!message.IsOutgoing || RoomSend(message) is { Lines.Count: > 0 }) return "";
        return message.Delivery == "failed" && AcceptedUnknown(message.DeliveryTracking) ? CoreStrings.Timeline_DeliveryLabel_1 : StatusText(DeliveryStatus(message));
    }

    // Machine entries (machine-stream.md "Fold view" and "Tool calls fold and the order rule"): nothing is hidden and nothing leaves its place in time. Consecutive folded entries of one fold_group
    // share one line (Folded of the first); only neighbours join. Expand is the inverse, so a list that came from a screen can be folded again.
    public static TimelineMessage[] VisibleMachine(IEnumerable<TimelineMessage> messages)
    {
        // F6: members of the open run collect in one list and are written into the line once (copying the array per member was O(n^2)).
        var result = new List<TimelineMessage>(); List<TimelineMessage>? run = null; var joined = false;
        void Close() { if (joined) result[^1] = result[^1] with { MachineEvent = result[^1].MachineEvent! with { Folded = [.. run!] } }; joined = false; }
        foreach (var message in Expand(messages))
            if (message.MachineEvent is { IsFolded: true, FoldGroup.Length: > 0 } entry && result.Count > 0 && result[^1].MachineEvent is { IsFolded: true } last && last.FoldGroup == entry.FoldGroup)
            { run ??= [.. last.Folded]; run.Add(message); joined = true; }
            else { Close(); result.Add(message); run = message.MachineEvent is { IsFolded: true } own ? [.. own.Folded] : null; }
        Close();
        return [.. result];
    }
    // The label of a line of one fold_group (machine-stream.md): n is the sum of fold_count (1 when absent). n > 1: "<group> ×<n>"; n = 1: the entry's own message when the line is one entry, else the message
    // of the member with fold_count 1; n = 0: "<group> ×<members>".
    // live: the run is the active one (Workspace.IsLiveToolRun); its header then shows the newest tool_use's input instead of the count, and keeps the count when no input came.
    public static string FoldLabel(IReadOnlyList<TimelineMessage> members, bool live = false)
    {
        if (live && members.LastOrDefault(member => member.MachineEvent is { View: "tool_use", Tool.Input.Length: > 0 }) is { } newest) return MemberPrefix(members, newest) + newest.MachineEvent!.Tool!.Input;
        var head = members[0].MachineEvent!; var n = members.Sum(member => member.MachineEvent!.FoldCount ?? 1);
        if (members.Count == 1) return members[0].Message ?? "";
        return n == 1 ? members.First(member => (member.MachineEvent!.FoldCount ?? 1) == 1).Message ?? "" : $"{head.FoldGroup} ×{(n == 0 ? members.Count : n)}";
    }
    // Owner 2026-12-04: a room run joins rows of any member; once it holds rows of more than one member, a command label and each opened row carry the row's member name in front.
    public static string MemberPrefix(IReadOnlyList<TimelineMessage> members, TimelineMessage row) =>
        members.Select(member => member.RoomMember?.Id).Distinct().Count() > 1 && row.RoomMember is { } who ? who.Title + ": " : "";
    public static IEnumerable<TimelineMessage> Expand(IEnumerable<TimelineMessage> messages) =>
        messages.SelectMany(m => m.MachineEvent is { Folded.Length: > 0 } entry ? new[] { m with { MachineEvent = entry with { Folded = [] } } }.Concat(entry.Folded) : [m]);
    // Reply (conversation reply.md "What can be quoted"): conversation rows and a machine seat's bubble row (machine-stream.md, a471-reply-forward-broken) only; a pending echo, a request card and a Bot-to-Bot row are not.
    public static bool IsQuotable(TimelineMessage message) => !PendingSend.IsLocal(message.Id) && message.SecretRequest is null && message.OwnerQuestion is null && (message.Kind is null or "message" or "interim" or "schedule" || message.MachineEvent is { Bubble: true });
    // a471-thinking-bubble (machine-stream.md "Thinking is drawn as a bubble"): a shown thinking row with text is drawn in the answer's incoming bubble, its whole text lighter and slanted; copy only (it is no reply, quote or forward row).
    public static bool IsThinkingBubble(TimelineMessage message) => message.MachineEvent is { View: "thinking", Text.Length: > 0, IsFolded: false };
    // Forward (forward.md "What can be forwarded"): the same rows as a reply plus Bot-to-Bot rows.
    // Owner 2026-12-04: a Bot-to-Bot row reads "<sender> → <recipient>"; the log's owner is whoever the row is a log of, a sent row is theirs to the peer.
    public static string PeerRoute(TimelineMessage message, string owner, string peer) => message.Direction == "sent" ? $"{owner} → {peer}" : $"{peer} → {owner}";
    public static bool IsForwardable(TimelineMessage message) => IsQuotable(message) || !PendingSend.IsLocal(message.Id) && message.Kind == "peer";
    // A room member's card sets the first plain paragraph beside the avatar: its lines up to a blank line or a line that opens a list, code fence, heading, quote or table. A text that opens with such a block has no lead and is drawn whole under the avatar row.
    public static (string Lead, string Remainder) SplitLead(string text)
    {
        var lines = text.Replace("\r\n", "\n").Split('\n');
        var count = 0;
        while (count < lines.Length && lines[count].Trim().Length != 0 && !OpensBlock(lines[count])) count++;
        if (count == 0) return ("", text.Trim('\n'));
        return (string.Join("\n", lines.Take(count)), string.Join("\n", lines.Skip(count)).Trim('\n'));
    }
    private static bool OpensBlock(string line) => System.Text.RegularExpressions.Regex.IsMatch(line, @"^\s*(?:[-*+] |\d+[.)] |```|~~~|#{1,6} |>|\|)");
    // The comment and the content of a forwarded or shared row; a row without origin (or with an unknown kind) is all comment-less content.
    public static (string Comment, string Content) OriginParts(TimelineMessage message)
    {
        var text = message.Message ?? "";
        if (message.Origin is not { Kind.Length: > 0 } origin || origin.ContentStart == 0) return ("", text);
        var runes = text.EnumerateRunes().ToArray();
        if (origin.ContentStart >= runes.Length) return (text.TrimEnd(), "");
        return (string.Concat(runes.Take(origin.ContentStart)).TrimEnd(), string.Concat(runes.Skip(origin.ContentStart)));
    }
    public static string? OriginMark(MessageOrigin origin) => origin.Kind switch { "forward" => CoreStrings.Timeline_OriginMark_1, "share" => origin.App is { Length: > 0 } app ? CoreStrings.Timeline_OriginMark_2(app) : CoreStrings.Timeline_OriginMark_3, _ => null };
    // Plain words for the refusals of a forward (forward.md "Failure handling"); anything else keeps the server's own message.
    public static string ForwardRefusal(BellApiException error) => error.Code switch
    {
        "FILE_NOT_SUPPORTED" => CoreStrings.Timeline_ForwardRefusal_1,
        "FORWARD_SOURCE_NOT_FOUND" => CoreStrings.Timeline_ForwardRefusal_2,
        "FILE_TOO_LARGE" or "TOO_MANY_FILES" => CoreStrings.Timeline_ForwardRefusal_3,
        "ORIGIN_INVALID" => CoreStrings.Timeline_ForwardRefusal_4,
        _ => error.Message
    };
    // Plain words for the refusals of a share-in (forward.md "Failure handling"); anything else keeps the server's own message.
    public static string ShareRefusal(BellApiException error) => error.Code switch
    {
        "FILE_NOT_SUPPORTED" => CoreStrings.Timeline_ShareRefusal_1,
        "FILE_TOO_LARGE" or "TOO_MANY_FILES" => CoreStrings.Timeline_ForwardRefusal_3,
        "ORIGIN_INVALID" => CoreStrings.Timeline_ShareRefusal_3,
        _ => error.Message
    };
    public static string UnavailableQuote  => CoreStrings.Timeline_UnavailableQuote_1;
    public static string QuoteNotFound  => CoreStrings.Timeline_QuoteNotFound_1;
    // reply.md "What the client draws": an unavailable part shows its saved excerpt and the fixed line under it; an unavailable whole-message reply shows only the fixed line.
    public static string QuoteBody(ReplyReference quote) => !quote.Available && !quote.Part ? UnavailableQuote : quote.Text.Length == 0 ? quote.Image ? CoreStrings.Timeline_QuoteBody_1 : "" : quote.Truncated ? quote.Text + "…" : quote.Text;
    public static string? QuoteNote(ReplyReference quote) => !quote.Available && quote.Part ? UnavailableQuote : null;

    // Mac BellDate.short / BellDate.long.
    public static string ShortTime(DateTimeOffset at, DateTimeOffset now)
    {
        var local = at.ToLocalTime(); var today = now.ToLocalTime().Date;
        return local.Date == today ? local.ToString(CoreStrings.Pattern_Time, CultureInfo.CurrentUICulture) : local.Date == today.AddDays(-1) ? CoreStrings.Approvals_DayHeading_2 : CoreStrings.Approvals_DayHeading_3(local.Month, local.Day);
    }
    public static string LongTime(DateTimeOffset at) => at.ToLocalTime().ToString(CoreStrings.Timeline_LongTime_1, CultureInfo.CurrentUICulture);

    // 最新ページは既存行の本文・配送状態を更新し、差分ページは30件を超える新着を補う。
    public static TimelineMessage[] Merge(IEnumerable<TimelineMessage> loaded, IEnumerable<TimelineMessage> updates)
    {
        var byId = loaded.ToDictionary(message => message.Id);
        foreach (var message in updates) byId[message.Id] = message;
        return byId.Values.OrderBy(message => message.At).ToArray();
    }
}