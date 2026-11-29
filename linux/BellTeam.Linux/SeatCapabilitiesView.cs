using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Media;

namespace BellTeam.Linux;

internal sealed class SeatCapabilitiesView : StackPanel
{
    public SeatCapabilitiesView()
    {
        Spacing = 16;
        Margin = new Thickness(16);
        AutomationProperties.SetAutomationId(this, "seat-capabilities");
    }

    public void ShowLoading(string message) => PresentNotice(InspectorUi.Progress(message));
    public void ShowUnavailable(string message) => PresentNotice(InspectorUi.Note(message, BellTheme.Muted));

    private void PresentNotice(Control notice)
    {
        Children.Clear();
        Children.Add(notice);
    }

    public void ShowSnapshot(string seatHeading, string liveness, string operationsHeading, IEnumerable<(string Operation, string Status)> operations)
    {
        Children.Clear();
        var seatState = InspectorUi.Note(liveness, BellTheme.Ink);
        AutomationProperties.SetAutomationId(seatState, "seat-liveness");
        Children.Add(Card(seatHeading, seatState));

        var operationRows = new StackPanel { Spacing = 10 };
        foreach (var (operation, status) in operations)
        {
            var row = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), ColumnSpacing = 12 };
            var label = InspectorUi.Note(operation, BellTheme.Ink);
            var value = InspectorUi.Note(status, BellTheme.Muted);
            AutomationProperties.SetName(row, $"{operation} {status}");
            Grid.SetColumn(value, 1);
            row.Children.Add(label);
            row.Children.Add(value);
            operationRows.Children.Add(row);
        }
        Children.Add(Card(operationsHeading, operationRows));
    }

    private static Border Card(string heading, Control body)
    {
        var title = new TextBlock { Text = heading, FontSize = 14, FontWeight = FontWeight.Bold, Foreground = BellTheme.Ink, TextWrapping = TextWrapping.Wrap };
        var frame = FormUi.Card(new StackPanel { Spacing = 12, Children = { title, body } });
        frame.Padding = new Thickness(16);
        return frame;
    }
}
