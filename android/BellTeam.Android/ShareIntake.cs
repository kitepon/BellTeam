using Android.Content;

namespace BellTeam.Android;

// F13: BellTeam is a share target for text and links (ACTION_SEND, text/plain). The text waits here for two minutes, like a join link, until the shell is connected and shows the same 共有 destination sheet the Linux window shows for dragged text.
// shortcut: text only; a shared image or file is not taken, upgrade when Android shares of images are asked for.
public static class ShareIntake
{
    private static string? pending;
    private static DateTime at;
    public static event Action? Changed;

    public static void Accept(Intent? intent)
    {
        if (intent?.Action != Intent.ActionSend || intent.Type != "text/plain" || intent.GetStringExtra(Intent.ExtraText) is not { Length: > 0 } text) return;
        pending = text; at = DateTime.UtcNow; Changed?.Invoke();
    }
    public static string? Take() { var text = DateTime.UtcNow - at < TimeSpan.FromMinutes(2) ? pending : null; pending = null; return text; }
}
