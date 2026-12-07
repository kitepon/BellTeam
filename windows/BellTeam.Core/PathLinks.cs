using System.Text.Json;
using System.Text.RegularExpressions;

namespace BellTeam.Core;

// Which text in a message opens the Workspace panel, shared by Windows, Linux and Android (Markdown views call this; the server resolves the path against the Bot's projectRoot).
public static class PathLinks
{
    // Absolute: at least two segments, so "/tmp" and URL tails ("https://host/a/b": the slash follows a word or a slash) stay text; a segment never ends in a dot, so a closing "." is not part of the path.
    // Relative: at least one "/" and a final file name with a letter-led extension ("docs/plan.md", "src/foo.mjs"); "A/B" and "iOS/Mac" have no extension and stay text.
    public static readonly Regex Path = new(@"(?<![\w/:.~@+-])(?:(?:/[\w.@+~-]*[\w@+~-]){2,}|(?:[\w@+~-][\w.@+~-]*/)+[\w@+~-][\w.@+~-]*\.[A-Za-z][A-Za-z0-9]{0,7}(?![\w/]))", RegexOptions.Compiled);

    // [name](file:///srv/a.md#L12) opens "/srv/a.md": the fragment is dropped, escapes are decoded. Any other address is not a path.
    public static string? FromFileUrl(string? address)
        => Uri.TryCreate(address, UriKind.Absolute, out var uri) && uri.IsFile && uri.AbsolutePath.Length > 1 ? Uri.UnescapeDataString(uri.AbsolutePath) : null;
}

// SSE "browser_session_opened" (browser module): a live browser session started; 0 -> 1 for a Bot is the cue to show the Workspace Browser tab.
public sealed record BrowserSessionOpened(string? OwnerBotId, int PreviousCountForBot, int ActiveCountForBot)
{
    public bool FirstForBot => PreviousCountForBot == 0 && ActiveCountForBot == 1;
    public static BrowserSessionOpened? From(JsonElement item)
        => item.TryGetProperty("previousCountForBot", out var before) && before.TryGetInt32(out var previous) && item.TryGetProperty("activeCountForBot", out var now) && now.TryGetInt32(out var active)
            ? new(item.TryGetProperty("ownerBotId", out var owner) && owner.ValueKind == JsonValueKind.String ? owner.GetString() : null, previous, active) : null;
}
