using System.Text.Json;

namespace BellTeam.Core;

// docs/architecture/app-harness-list.md: the AI list every picker draws from (GET /api/harnesses).
public sealed record HarnessListRow(string Id, string Name, string[] Uses, bool? PlanMode = null);
public sealed record HarnessChoice(string Id, string Label, bool Retired = false);

/// <summary>Rows null: no answer (older server, failure, unreadable body), so the app's own lists of today apply.</summary>
public sealed class HarnessList(HarnessListRow[]? rows)
{
    public const string Member = "member", FallbackHome = "fallbackHome", FallbackTarget = "fallbackTarget", Background = "background";
    public static HarnessList Unanswered { get; } = new(null);
    public HarnessListRow[]? Rows { get; } = rows;
    public bool Answered => Rows is not null;

    public static async Task<HarnessList> ReadAsync(BellApi api, CancellationToken token = default)
    {
        try { return Parse(await api.GetAsync<JsonElement>("/api/harnesses", token)); }
        catch (Exception) when (!token.IsCancellationRequested) { return Unanswered; }
    }

    // A row without id, name or uses is skipped, not the whole list; unknown fields and uses are ignored.
    public static HarnessList Parse(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("harnesses", out var list) || list.ValueKind != JsonValueKind.Array) return Unanswered;
        static string? Text(JsonElement row, string name) => row.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String && value.GetString() is { Length: > 0 } text ? text : null;
        var rows = new List<HarnessListRow>();
        foreach (var row in list.EnumerateArray())
        {
            if (row.ValueKind != JsonValueKind.Object || Text(row, "id") is not { } id || Text(row, "name") is not { } name
                || !row.TryGetProperty("uses", out var uses) || uses.ValueKind != JsonValueKind.Array) continue;
            bool? plan = row.TryGetProperty("planMode", out var mode) && mode.ValueKind is JsonValueKind.True or JsonValueKind.False ? mode.GetBoolean() : null;
            rows.Add(new(id, name, [.. uses.EnumerateArray().Where(use => use.ValueKind == JsonValueKind.String).Select(use => use.GetString()!)], plan));
        }
        return new([.. rows]);
    }

    private HarnessListRow? Row(string? id) => Rows?.FirstOrDefault(row => row.Id == id);
    // The app's own text for an id it knows, else the server's name, else the id.
    public string Label(string id) => BotProfileText.HarnessName(id) is var own && own != id ? own : Row(id)?.Name ?? id;
    public bool PlanSupported(string? id) => Row(id)?.PlanMode ?? SeatControlApi.PlanSupported(id);

    /// <summary>A picker's rows: the offered ones in the server's order, else the app's list of today. A saved value stays selectable; Retired marks one the server (or, without its answer, the app) has no row for.</summary>
    public HarnessChoice[] Choices(string use, IEnumerable<(string Id, string Label)> today, string? saved)
    {
        var choices = (Rows is null ? today.Select(item => new HarnessChoice(item.Id, item.Label))
            : Rows.Where(row => row.Uses.Contains(use)).Select(row => new HarnessChoice(row.Id, Label(row.Id)))).ToList();
        if (!string.IsNullOrEmpty(saved) && choices.All(choice => choice.Id != saved)) choices.Add(new(saved, Label(saved), Row(saved) is null));
        return [.. choices];
    }

    /// <summary>The preselection stays today's; a list that does not offer it gives its first row.</summary>
    public static string Default(HarnessChoice[] choices, string today) => choices.Any(choice => choice.Id == today) || choices.Length == 0 ? today : choices[0].Id;
}
