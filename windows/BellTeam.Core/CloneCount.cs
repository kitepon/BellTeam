namespace BellTeam.Core;

// work-graph behavior-spec.md "Active clones": total seats = the main seat plus the active clones; nothing is drawn for none. Shared by Windows, Linux and Android.
public static class CloneCount
{
    public static string? Badge(int active) => active >= 1 ? $"×{active + 1}" : null;
}
