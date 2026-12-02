using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;

namespace BellTeam.App;

// A running line: the word stays put and only the trailing dots change (1 to 3).
public sealed class DotsText : TextBlock
{
    public static readonly DependencyProperty SourceProperty = DependencyProperty.Register(nameof(Source), typeof(string), typeof(DotsText), new PropertyMetadata("", (d, _) => ((DotsText)d).Update()));
    private static readonly DispatcherTimer Timer = new() { Interval = TimeSpan.FromMilliseconds(500) };
    private static int phase = 3;
    private static event Action? Tick;
    static DotsText() => Timer.Tick += (_, _) => { phase = phase % 3 + 1; Tick?.Invoke(); };
    public string Source { get => (string)GetValue(SourceProperty); set => SetValue(SourceProperty, value); }
    public DotsText()
    {
        Loaded += (_, _) => { Tick += Update; Timer.Start(); Update(); };
        Unloaded += (_, _) => { Tick -= Update; if (Tick is null) Timer.Stop(); };
    }
    public static string Frame(string source, int dots) => source.TrimEnd('…', '.') + new string('.', dots);
    private void Update() => Text = Source.EndsWith('…') || Source.EndsWith('.') ? Frame(Source, phase) : Source;
}
