using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;

namespace BellTeam.Linux;

// Original per-harness badges (no third-party marks): a color and a motif each, the same six as Apple and Windows (Owner: Option A).
public static class HarnessBadge
{
    private static readonly string Burst = string.Concat(Enumerable.Range(0, 8).Select(index =>
    {
        var (sin, cos) = Math.SinCos(index * Math.PI / 4);
        return FormattableString.Invariant($"M{12 + 3.5 * cos:0.##},{12 + 3.5 * sin:0.##} L{12 + 9 * cos:0.##},{12 + 9 * sin:0.##} ");
    }));
    private static readonly string Chip = Icons.RoundedRect(7, 7, 10, 10, 1.5) + "M10,3.5 V7 M14,3.5 V7 M10,17 V20.5 M14,17 V20.5 M3.5,10 H7 M3.5,14 H7 M17,10 H20.5 M17,14 H20.5";

    public static (string Color, string Path, bool Filled) Look(string harness) => harness switch
    {
        "antigravity" => ("#6147D4", "M12,3 a9,9 0 1 0 0.01,0 Z M12,16.5 V8 M8,11.5 L12,7.5 L16,11.5", false),
        "claude" => ("#D97757", Burst, false),
        "codex" => ("#10A37F", "M9,7 L4,12 L9,17 M15,7 L20,12 L15,17 M13.5,6 L10.5,18", false),
        "gemini" => ("#3B82F6", "M12,3 L20,12 L12,21 L4,12 Z M4,12 H20", false),
        "gemini-web" => ("#1A73E8", "M12,3 C12,8 16,12 21,12 C16,12 12,16 12,21 C12,16 8,12 3,12 C8,12 12,8 12,3 Z", false),
        "grok" => ("#1F2937", "M13.5,2.5 L5,13.5 H11 L10,21.5 L19,10 H13 Z", true),
        "cursor" => ("#0EA5E9", "M5,3 L19,11 L12,13 L9.5,20 Z", true),
        _ => ("#6147D4", Chip, false),
    };

    public static Control Tile(string harness, double side)
    {
        var (color, path, filled) = Look(harness);
        return new Border
        {
            Width = side, Height = side, CornerRadius = new CornerRadius(side * .24), Background = new SolidColorBrush(Avalonia.Media.Color.Parse(color)), VerticalAlignment = VerticalAlignment.Center,
            Child = Icons.Draw(path, side * .56, Brushes.White, filled, filled ? 0 : 2), IsHitTestVisible = false,
        };
    }

    // The badge to the left of a row's text.
    public static Control Row(string harness, Control text, double side = 34)
    {
        // The text column is bounded so its lines wrap; a horizontal stack would give it unlimited width.
        var row = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*"), ColumnSpacing = 12 };
        Grid.SetColumn(text, 1); row.Children.Add(Tile(harness, side)); row.Children.Add(text); return row;
    }
}
