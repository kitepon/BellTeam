using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

// The folding room and member groups of the conversation list (Linux sidebar and Android list page). The folded groups are saved in LocalSettings.CollapsedGroups; none folded is the default.
// A folded group keeps its header with the count, and an amber count of the rows that wait on a tool approval, so nothing that needs the person hides behind the fold.
public static class SidebarGroups
{
    public static string Key(bool isRoom) => isRoom ? "rooms" : "members";

    private static HashSet<string>? folded;
    private static SettingsStore Store => new(SettingsStore.UserDirectory);

    public static bool IsFolded(string key)
    {
        if (folded is null)
        {
            try { folded = [.. Store.Load().CollapsedGroups]; }
            catch (Exception error) when (error is IOException or System.Text.Json.JsonException or InvalidDataException) { Console.Error.WriteLine(error.Message); folded = []; }
        }
        return folded.Contains(key);
    }

    public static void Toggle(string key)
    {
        var now = !IsFolded(key);
        if (now) folded!.Add(key); else folded!.Remove(key);
        try { var store = Store; store.Save(store.Load() with { CollapsedGroups = [.. folded] }); }
        catch (Exception error) when (error is IOException or System.Text.Json.JsonException or InvalidDataException or UnauthorizedAccessException) { Console.Error.WriteLine(error.Message); }
    }

    // Test seam: forget the cached state so the next read comes from the settings file.
    internal static void Reset() => folded = null;

    public static Control Header(string key, string title, int count, int waiting, Action changed, Thickness margin)
    {
        var open = !IsFolded(key);
        var chevron = Icons.Draw(open ? Icons.ChevronDown : Icons.ChevronRight, 14, BellTheme.Muted, thickness: 2); chevron.VerticalAlignment = VerticalAlignment.Center; chevron.Margin = new Thickness(0, 0, 6, 0);
        var left = new StackPanel { Orientation = Orientation.Horizontal, Children = { chevron, new TextBlock { Text = title, FontSize = 14, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Muted, VerticalAlignment = VerticalAlignment.Center } } };
        var right = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
        if (!open && waiting > 0) right.Children.Add(new Border { Background = new SolidColorBrush(Color.FromRgb(184, 106, 0)), CornerRadius = new CornerRadius(8), Padding = new Thickness(6, 1), Child = new TextBlock { Text = waiting.ToString(), FontSize = 11, FontWeight = FontWeight.SemiBold, Foreground = Brushes.White } });
        right.Children.Add(new TextBlock { Text = count.ToString(), FontSize = 14, Foreground = BellTheme.Muted });
        var grid = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), Children = { left, right } }; Grid.SetColumn(right, 1);
        var button = new Button { Classes = { "plain" }, Background = Brushes.Transparent, Margin = margin, Padding = new Thickness(0, 4), HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch, Content = grid };
        AutomationProperties.SetName(button, title + " " + count);
        button.Click += (_, _) => { Toggle(key); changed(); };
        return button;
    }
}
