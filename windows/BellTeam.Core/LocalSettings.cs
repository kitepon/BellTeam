using System.Text.Json;

namespace BellTeam.Core;

public sealed record WindowPlacement(double Left, double Top, double Width, double Height, bool Maximized);
public sealed record LocalSettings
{
    public string? ServerUrl { get; init; }
    public WindowPlacement? Window { get; init; }
    public bool NotificationsEnabled { get; init; }
    public string[] CollapsedGroups { get; init; } = [];   // sidebar list groups the person folded ("rooms", "members"); empty = all open
    public string? Language { get; init; }   // AppLanguage id; null follows the OS
    public ConversationOpening ConversationOpening { get; init; } = ConversationOpening.Rise;
    public UpdateRequest[] UpdateRequests { get; init; } = [];
    public UpdateNotificationSeen[] UpdateNotifications { get; init; } = [];
}
public sealed class SettingsStore(string directory)
{
    // Create: on Linux an absent ~/.local/share would otherwise yield "" and a settings folder relative to the working directory.
    public static string UserDirectory => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.Create), "BellTeam");
    public string FilePath => Path.Combine(directory, "settings.json");
    public LocalSettings Load()
    {
        if (!File.Exists(FilePath)) return new();
        return JsonSerializer.Deserialize<LocalSettings>(File.ReadAllText(FilePath), BellApi.Json)
            ?? throw new InvalidDataException(CoreStrings.LocalSettings_Load_1);
    }
    public void Save(LocalSettings settings)
    {
        Directory.CreateDirectory(directory);
        var temporary = FilePath + ".tmp";
        File.WriteAllText(temporary, JsonSerializer.Serialize(settings, BellApi.Json));
        long? deadline = null;
        while (true)
        {
            try { File.Move(temporary, FilePath, true); return; }
            // Windows: another process can hold the file for a moment and signals no release.
            catch (UnauthorizedAccessException) when (Environment.TickCount64 < (deadline ??= Environment.TickCount64 + 500)) { Thread.Sleep(10); }
        }
    }
}
