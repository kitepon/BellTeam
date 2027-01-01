using System.ComponentModel;
using System.Reflection;
using System.Text.Json;

namespace BellTeam.Core;

// 同じ会話行の部品を維持し、SSE更新中の入力と読込済み画像を残す。
public sealed class MessageItem(TimelineMessage message) : INotifyPropertyChanged
{
    public TimelineMessage Message { get; private set; } = message;
    public event PropertyChangedEventHandler? PropertyChanged;
    public void Update(TimelineMessage value)
    {
        if (Same(Message, value)) return;
        Message = value;
        PropertyChanged?.Invoke(this, new(nameof(Message)));
    }

    // Record equality compares an array or a JsonElement by reference, so a row read again from the server never equals itself. Compares the stored fields by value.
    private static bool Same(object? a, object? b)
    {
        if (Equals(a, b)) return true;
        if (a is null || b is null || a.GetType() != b.GetType()) return false;
        if (a is JsonElement json) return json.ValueKind != JsonValueKind.Undefined && ((JsonElement)b).ValueKind != JsonValueKind.Undefined && JsonElement.DeepEquals(json, (JsonElement)b);
        if (a is Array list) { var other = (Array)b; return list.Length == other.Length && Enumerable.Range(0, list.Length).All(i => Same(list.GetValue(i), other.GetValue(i))); }
        var type = a.GetType();
        return type.Assembly == typeof(MessageItem).Assembly
            && type.GetFields(BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic).All(field => Same(field.GetValue(a), field.GetValue(b)));
    }
    internal static bool SameRows(IReadOnlyList<TimelineMessage> a, IReadOnlyList<TimelineMessage> b) => a.Count == b.Count && Enumerable.Range(0, a.Count).All(i => Same(a[i], b[i]));
}
