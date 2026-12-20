using System.Net.Http;
using System.Text.Json;

namespace BellTeam.Core;

// MCP inventory client; contract docs/mcp-inventory-contract.md (Rev 2) §2.1, Owner-only /api/mcp-servers. Shared by every .NET client (Windows, Linux, Android).
public sealed record McpItem(string Id, string Name, string Origin, bool Editable, string ManagedBy, string Transport, string[] Harnesses, string Status, string Summary, string[]? EnvKeys, string[]? HeaderKeys);
public sealed record McpSync(string State, string? LastAppliedAt, string? Error);
public sealed record McpInventoryRecord(string Schema, McpItem[] Items, McpSync Sync);

// Transport "stdio" needs Command (+ Args, Env); "http" needs Url (+ Headers). The server validates; the client only shapes the body.
public sealed record McpAddition(string Id, string Name, string Transport, string? Command = null, string[]? Args = null, Dictionary<string, string>? Env = null, string? Url = null, Dictionary<string, string>? Headers = null);

public static class McpInventory
{
    public const string Path = "/api/mcp-servers";
    public const string ApplyFailed = "apply_failed";

    public static Task<McpInventoryRecord> ReadAsync(BellApi api, CancellationToken token = default) => api.GetAsync<McpInventoryRecord>(Path, token);

    // The write answers carry a redacted item and the sync state; the screen reads the list again instead (one source of truth).
    public static Task AddAsync(BellApi api, McpAddition addition, CancellationToken token = default) => api.PostAsync<JsonElement>(Path, addition, token);

    public static Task DeleteAsync(BellApi api, string id, CancellationToken token = default) => api.DeleteAsync(Path + "/" + Uri.EscapeDataString(id), token);

    public static Task SyncAsync(BellApi api, CancellationToken token = default) => api.PostAsync<JsonElement>(Path + "/sync", new { }, token);

    // One pair per line ("KEY=VALUE" for env, "Name: value" for headers); blank lines are skipped. A line without the separator throws FormatException naming the line.
    public static Dictionary<string, string>? Pairs(string text, char separator)
    {
        var pairs = new Dictionary<string, string>();
        foreach (var line in text.Split('\n').Select(line => line.Trim()).Where(line => line.Length != 0))
        {
            var cut = line.IndexOf(separator);
            if (cut <= 0) throw new FormatException(line);
            pairs[line[..cut].Trim()] = line[(cut + 1)..].Trim();
        }
        return pairs.Count == 0 ? null : pairs;
    }

    public static string[]? Lines(string text) => text.Split('\n').Select(line => line.Trim()).Where(line => line.Length != 0).ToArray() is { Length: > 0 } lines ? lines : null;
}
