using Avalonia.Media;

namespace BellTeam.Linux;

public static class BellColors
{
    // Member accent: the avatar's representative colour; the profile colour only without an avatar or when the picture gives no colour.
    private static readonly Dictionary<string, (string Source, Color? Tone)> Tones = [];

    public static Color Accent(string? botId, string? name) => botId is not null && Tones.TryGetValue(botId, out var known) && known.Tone is { } tone ? tone : Accent(name);

    public static Color Accent(string? name) => name switch
    {
        "rose" => Color.FromRgb(232, 107, 148), "indigo" => Color.FromRgb(69, 89, 194),
        "sky" => Color.FromRgb(71, 161, 227), "mint" => Color.FromRgb(46, 179, 158), "amber" => Color.FromRgb(232, 158, 71),
        _ => Color.FromRgb(97, 71, 212)
    };

    // Reads each member's picture once per version; true when any accent changed. A failed read is retried at the next roster read.
    internal static async Task<bool> ReadTonesAsync(IEnumerable<(string BotId, string? Source)> members, Func<string, Task<Avalonia.Media.Imaging.Bitmap>> load)
    {
        var changed = false;
        await Task.WhenAll(members.ToArray().Select(async member =>
        {
            var (id, source) = member;
            var had = Tones.TryGetValue(id, out var old);
            if (source is null) { if (Tones.Remove(id) && old.Tone is not null) changed = true; return; }
            if (had && old.Source == source) return;
            Tones[id] = (source, old.Tone);
            try
            {
                var tone = WorkGraphColors.Representative(await load(source));
                if (!Tones.TryGetValue(id, out var current) || current.Source != source) return;
                Tones[id] = (source, tone);
                if (tone != old.Tone) changed = true;
            }
            // The tile of the same picture shows the error.
            catch (Exception) { Tones.Remove(id); }
        }));
        return changed;
    }

    // Accent used as text on a light ground: darkened until it reads at 4.5:1 on white.
    public static Color Readable(Color color)
    {
        static double Linear(byte v) { var c = v / 255.0; return c <= 0.04045 ? c / 12.92 : Math.Pow((c + 0.055) / 1.055, 2.4); }
        while (1.05 / (0.2126 * Linear(color.R) + 0.7152 * Linear(color.G) + 0.0722 * Linear(color.B) + 0.05) < 4.5)
            color = Color.FromArgb(color.A, (byte)(color.R * 0.92), (byte)(color.G * 0.92), (byte)(color.B * 0.92));
        return color;
    }
}
