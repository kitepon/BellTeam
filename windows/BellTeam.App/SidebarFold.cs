using System.IO;
using System.Text.Json;
using BellTeam.Core;

namespace BellTeam.App;

// Whether the room list and the member list of the sidebar are open (both open by default). Its own file, not LocalSettings: Core is shared with Linux.
internal static class SidebarFold
{
    private sealed record State(bool Rooms = true, bool Members = true);
    public static string Directory { get; set; } = SettingsStore.UserDirectory;
    private static string FilePath => Path.Combine(Directory, "sidebar-fold.json");
    // F49: group headers ask on the UI thread each time they are rebuilt; the file is read once per directory.
    private static (string Directory, State Value)? read;
    private static State Read()
    {
        if (read is { } held && held.Directory == Directory) return held.Value;
        var state = File.Exists(FilePath) ? JsonSerializer.Deserialize<State>(File.ReadAllText(FilePath), BellApi.Json) ?? new() : new();
        read = (Directory, state); return state;
    }
    public static bool IsExpanded(bool rooms) => rooms ? Read().Rooms : Read().Members;
    public static void Set(bool rooms, bool expanded)
    {
        var state = Read(); state = rooms ? state with { Rooms = expanded } : state with { Members = expanded };
        System.IO.Directory.CreateDirectory(Directory); File.WriteAllText(FilePath, JsonSerializer.Serialize(state, BellApi.Json));
        read = (Directory, state);
    }
}
