using System.Text.Json;
using System.Text.Json.Nodes;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

public static class BellColors
{
    // Member accent (windows-architecture.md "メンバーの色"): the avatar's representative colour; the profile colour only without an avatar or when the picture gives no colour.
    // requested: the avatar url last asked for, per member. tones: the colour of the last picture that loaded and was not grey.
    private static readonly Dictionary<string, string> requested = [];
    private static readonly Dictionary<string, Color> tones = [];
    private static string server = "";
    // member-colour.machine.json, one per member with a picture: it alone sets and removes a tone.
    private static readonly Dictionary<string, StateMachineRunner> colours = [];
    private static bool toneChanged;

    public static Color Accent(string? botId, string? name) => botId is not null && tones.TryGetValue(botId, out var tone) ? tone : Accent(name);

    public static Color Accent(string? name) => name switch
    {
        "rose" => Color.FromRgb(232, 107, 148), "indigo" => Color.FromRgb(69, 89, 194),
        "sky" => Color.FromRgb(71, 161, 227), "mint" => Color.FromRgb(46, 179, 158), "amber" => Color.FromRgb(232, 158, 71),
        _ => Color.FromRgb(97, 71, 212)
    };

    // Called on every roster read with each member's avatar url (null without an avatar); changed runs as each colour appears, moves or goes.
    internal static Task ReadTonesAsync(string origin, IEnumerable<(string BotId, string? Source)> members, Func<string, Task<Avalonia.Media.Imaging.Bitmap>> load, Action changed)
    {
        toneChanged = false;
        if (server != origin) { server = origin; Forget(colours.Keys.ToArray()); }
        var current = members.Where(member => member.Source is not null).ToDictionary(member => member.BotId, member => member.Source!);
        Forget(colours.Keys.Where(id => !current.ContainsKey(id)).ToArray());
        if (toneChanged) changed();
        return Task.WhenAll(current.Where(member => requested.GetValueOrDefault(member.Key) != member.Value).ToArray().Select(async member =>
        {
            var (id, source) = member;
            requested[id] = source;
            var colour = colours.TryGetValue(id, out var running) ? running : colours[id] = Colour(id);
            void Send(JsonObject message)
            {
                toneChanged = false;
                colour.Send(message);
                if (toneChanged) changed();
            }
            Send(new() { ["type"] = "ASK" });
            try
            {
                var picture = await load(source);
                if (requested.GetValueOrDefault(id) != source) return;
                Send(WorkGraphColors.Representative(picture) is { } tone ? new() { ["type"] = "COLOUR", ["argb"] = tone.ToUInt32() } : new() { ["type"] = "GREY" });
            }
            // An unreadable picture keeps the colour already shown; the next roster read asks again. The avatar tile reports the error.
            catch (Exception) { if (requested.GetValueOrDefault(id) == source) { requested.Remove(id); Send(new() { ["type"] = "FAILED" }); } }
        }));
    }

    private static void Forget(string[] ids)
    {
        foreach (var id in ids)
        {
            colours[id].Send("REMOVED");
            colours.Remove(id);
            requested.Remove(id);
        }
    }

    private static StateMachineRunner Colour(string id) => new(LinuxMachines.Load("member-colour"), new()
    {
        Actions = new Dictionary<string, Action<JsonObject, JsonElement?>>
        {
            ["show"] = (message, _) =>
            {
                var tone = Color.FromUInt32(message["argb"]!.GetValue<uint>());
                if (tones.TryGetValue(id, out var before) && before == tone) return;
                tones[id] = tone; toneChanged = true;
            },
            ["drop"] = (_, _) => toneChanged |= tones.Remove(id),
        },
    });

    // The accent as text: darkened until 4.5:1 on its own tint (alpha 46) over the darkest stop of ConversationBackground.
    public static Color Readable(Color accent)
    {
        static double Linear(byte v) { var c = v / 255.0; return c <= 0.04045 ? c / 12.92 : Math.Pow((c + 0.055) / 1.055, 2.4); }
        static double Luminance(Color c) => 0.2126 * Linear(c.R) + 0.7152 * Linear(c.G) + 0.0722 * Linear(c.B);
        static byte Over(byte top, byte bottom) => (byte)Math.Round((top * 46 + bottom * 209) / 255.0);
        var surface = Luminance(Color.FromRgb(Over(accent.R, 0xF1), Over(accent.G, 0xEC), Over(accent.B, 0xFF)));
        var text = accent;
        while ((surface + 0.05) / (Luminance(text) + 0.05) < 4.5) text = Color.FromRgb((byte)(text.R * 0.95), (byte)(text.G * 0.95), (byte)(text.B * 0.95));
        return text;
    }
}
