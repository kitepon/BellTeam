using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Threading;

namespace BellTeam.Linux;

// A running direct-chat turn: one small left-aligned line (the server's workingWord) whose trailing dots are the only thing that moves.
public sealed class WorkingLine : TextBlock
{
    private readonly DispatcherTimer timer = new() { Interval = TimeSpan.FromMilliseconds(500) };
    private string? word;
    private int dots = 1;

    public WorkingLine()
    {
        FontSize = 12; Foreground = BellTheme.Muted; HorizontalAlignment = HorizontalAlignment.Left; Margin = new Thickness(2, 0, 0, 6); IsVisible = false;
        timer.Tick += (_, _) => { dots = dots % 3 + 1; Draw(); };
    }

    public void Set(string? value)
    {
        if (value == word) return;
        word = value; dots = 1; IsVisible = value is not null; Draw();
        if (value is null) timer.Stop(); else timer.Start();
    }

    private void Draw() => Text = word is null ? "" : word + new string('.', dots);
}
