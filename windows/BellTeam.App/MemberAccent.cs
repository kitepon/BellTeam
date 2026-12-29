using System.Windows;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace BellTeam.App;

/// <summary>Sole owner of a member's accent colour (windows-architecture.md "メンバーの色"): the avatar's representative colour,
/// else the profile theme colour. UI thread only.</summary>
public static class MemberAccent
{
    // requested: the avatar url last asked for, per member. tones: the colour of the last picture that loaded and was not grey.
    private static readonly Dictionary<string, string> requested = [];
    private static readonly Dictionary<string, Color> tones = [];
    private static string server = "";
    public static event Action? Changed;

    public static Color Of(string? botId, string? profileColor) => botId is not null && tones.TryGetValue(botId, out var tone) ? tone : BellColors.Accent(profileColor);

    /// <summary>The accent as text: darkened until 4.5:1 on its own tint (alpha 46) over the darkest stop of ConversationBackground.</summary>
    public static Color Ink(Color accent)
    {
        static byte Over(byte top, byte bottom) => (byte)Math.Round((top * 46 + bottom * 209) / 255.0);
        var surface = Color.FromRgb(Over(accent.R, 0xF1), Over(accent.G, 0xEC), Over(accent.B, 0xFF));
        var text = accent;
        while (Contrast(surface, text) < 4.5) text = Color.FromRgb((byte)(text.R * 0.95), (byte)(text.G * 0.95), (byte)(text.B * 0.95));
        return text;
    }

    internal static double Contrast(Color light, Color dark)
    {
        static double Luminance(Color color)
        {
            static double Linear(byte value) { var c = value / 255.0; return c <= 0.04045 ? c / 12.92 : Math.Pow((c + 0.055) / 1.055, 2.4); }
            return 0.2126 * Linear(color.R) + 0.7152 * Linear(color.G) + 0.0722 * Linear(color.B);
        }
        return (Luminance(light) + 0.05) / (Luminance(dark) + 0.05);
    }

    /// <summary>Called on every roster read with each member's avatar url (ConversationEntry.AvatarUrl, null without an avatar).</summary>
    public static void Refresh(string origin, IEnumerable<(string Id, string? Url)> members, Func<string, Task<BitmapSource>> load)
    {
        var changed = false;
        if (server != origin) { server = origin; changed = tones.Count > 0; requested.Clear(); tones.Clear(); }
        var current = members.Where(member => member.Url is not null).ToDictionary(member => member.Id, member => member.Url!);
        foreach (var id in requested.Keys.Where(id => !current.ContainsKey(id)).ToArray()) { requested.Remove(id); changed |= tones.Remove(id); }
        // A member whose failed load left no request still keeps a colour: drop it once the avatar is gone.
        foreach (var id in tones.Keys.Where(id => !current.ContainsKey(id)).ToArray()) changed |= tones.Remove(id);
        if (changed) Changed?.Invoke();
        foreach (var (id, url) in current)
            if (!requested.TryGetValue(id, out var asked) || asked != url) { requested[id] = url; _ = LoadAsync(id, url, load); }
    }

    private static async Task LoadAsync(string id, string url, Func<string, Task<BitmapSource>> load)
    {
        try
        {
            var bitmap = await load(url);
            if (requested.GetValueOrDefault(id) != url) return;
            var had = tones.TryGetValue(id, out var before);
            if (WorkGraphColors.Representative(bitmap) is { } tone) { tones[id] = tone; if (!had || before != tone) Changed?.Invoke(); }
            else if (tones.Remove(id)) Changed?.Invoke();
        }
        // An unreadable picture keeps the colour already shown; the next roster read asks again. The avatar tile reports the error.
        catch (Exception) { if (requested.GetValueOrDefault(id) == url) requested.Remove(id); }
    }

    /// <summary>Repaints an element when a colour arrives, only while it is loaded (the static event must not keep it alive).</summary>
    public static void Watch(FrameworkElement element, Action repaint)
    {
        void Arrived() { if (element.Dispatcher.CheckAccess()) repaint(); else element.Dispatcher.BeginInvoke(repaint); }
        element.Loaded += (_, _) => { Changed -= Arrived; Changed += Arrived; repaint(); };
        element.Unloaded += (_, _) => Changed -= Arrived;
    }
}
