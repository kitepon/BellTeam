using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace BellTeam.Core;

// Status values the roster and the history carry beside the member: a field of the wrong type reads as absent and a value that is not an object
// reads as no value, so a malformed notice never breaks the member list or the history (Mac `try?` decoding of the same fields).
public abstract class LenientObjectReader<T> : JsonConverter<T?> where T : class
{
    protected abstract T From(JsonElement element);
    public override T? Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        using var document = JsonDocument.ParseValue(ref reader);
        return document.RootElement.ValueKind == JsonValueKind.Object ? From(document.RootElement) : null;
    }
    public override void Write(Utf8JsonWriter writer, T? value, JsonSerializerOptions options) => throw new NotSupportedException();
    protected static string? Text(JsonElement element, string name) => element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
}

// Bot item `seatLaunch` (execution remote-seat.md "Launch notice"): why a terminal member did not start.
public sealed record SeatLaunch(string? Code, string? Action, string? TerminalId = null)
{
    // The notice asks the Owner to log in to the AI on the terminal (Aiterm's launch refusal, terminals' C8 check, Claude's preflight); the login screen is `?terminalId=` of the harness-auth contract.
    public bool LoginRequired => Code is "AGENT_AUTH_REQUIRED" or "CLAUDE_AUTH_NOT_AUTHENTICATED" or "VENDOR_ONBOARDING_REQUIRED";
    // The one plain line (same as Web and the Mac SeatLaunch.line): the action, or the code when the action is blank.
    public string Line => new[] { Action, Code }.Select(text => text?.Trim()).FirstOrDefault(text => !string.IsNullOrEmpty(text)) is { } reason ? CoreStrings.MemberState_Line_1(reason) : CoreStrings.MemberState_Line_2;
}
public sealed class SeatLaunchReader : LenientObjectReader<SeatLaunch> { protected override SeatLaunch From(JsonElement element) => new(Text(element, "code"), Text(element, "action"), Text(element, "terminalId")); }

// Bot item `limitWait` (execution limit-wait.md): the member waits for a usage limit; resetAt is when it resumes, if known.
public sealed record LimitWait(string? ResetAt)
{
    // Local time of the device in the pattern of the app's language; without a readable time the short line.
    public string Line => DateTimeOffset.TryParse(ResetAt, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at)
        ? CoreStrings.MemberState_LimitWait_1(at.ToLocalTime().ToString(CoreStrings.Pattern_DateTime, CultureInfo.CurrentUICulture))
        : CoreStrings.MemberState_LimitWait_2;
}
public sealed class LimitWaitReader : LenientObjectReader<LimitWait> { protected override LimitWait From(JsonElement element) => new(Text(element, "resetAt")); }

// Bot item `configurationApplication` (execution configuration-requests.md "Application view"): what happened to the last settings change of a running member.
public sealed record ConfigurationApplication(string? State, string? Message)
{
    // The member editor's status line, worded as the Web renderBotConfigurationStatus and the Mac ConfigurationApplication.line.
    // Null for a new member (no bot) and for a failed record without a message.
    public static string? Line(Bot? bot)
    {
        if (bot is null) return null;
        var record = bot.ConfigurationApplication;
        return record?.State switch
        {
            "pending" => CoreStrings.MemberState_Line_3,
            "failed" => string.IsNullOrEmpty(record.Message) ? null : record.Message,
            "accepted" => CoreStrings.MemberState_Line_4,
            _ => bot.Online ? CoreStrings.MemberState_Line_5 : CoreStrings.MemberState_Line_6
        };
    }
    // The state that picks the icon and colour: only the three recorded states; anything else is a plain line.
    public static string? Marked(Bot? bot) => bot?.ConfigurationApplication?.State is { } state && (state is "pending" or "accepted" or "failed") ? state : null;
}
public sealed class ConfigurationApplicationReader : LenientObjectReader<ConfigurationApplication> { protected override ConfigurationApplication From(JsonElement element) => new(Text(element, "state"), Text(element, "message")); }

// History row `seat` / `from_seat` / `to_seat`: the kind (fork-inquiry.md), and of a clone its id and display number (clone-chat.md).
public sealed record MessageSeat(string? Kind, string? CloneId = null, int? Number = null)
{
    public bool IsClone => Kind == "clone";
}
public sealed class MessageSeatReader : LenientObjectReader<MessageSeat>
{
    protected override MessageSeat From(JsonElement element) => new(Text(element, "kind"), Text(element, "clone_id"),
        element.TryGetProperty("number", out var value) && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number) && number > 0 ? number : null);
}
