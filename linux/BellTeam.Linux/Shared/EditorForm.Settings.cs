using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Layout;
using Avalonia.Media;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

// The form building blocks the settings editors use (ported with SettingsUi); Labeled is the one labelled row, also behind FormUi and FormKit.
public abstract partial class EditorFormView
{
    // ---- Form building blocks shared by both editors ----
    internal static Button LinkButton(string label, Action click, bool enabled = true, bool destructive = false)
    {
        var button = new Button { Classes = { "plain" }, Content = label, HorizontalAlignment = HorizontalAlignment.Left, Padding = default, Margin = default, FontSize = 13, FontWeight = FontWeight.Normal, Foreground = destructive ? Red : Violet, Background = Brushes.Transparent, IsEnabled = enabled };
        button.Click += (_, _) => click(); AutomationProperties.SetName(button, label); return button;
    }
    internal static Border Note(string text, IBrush? color = null, double size = 13) => Row(Text(text, size, color ?? Secondary));
    internal static Border Labeled(string label, Control control, double labelWidth = 0)
    {
        var caption = Text(label, 13); caption.VerticalAlignment = VerticalAlignment.Center;
        control.HorizontalAlignment = HorizontalAlignment.Right; control.VerticalAlignment = VerticalAlignment.Center;
        return Row(new LabeledRow(labelWidth, control.MinWidth) { Children = { caption, control } });
    }

    // Label and control side by side while both fit; otherwise the control goes under the label.
    internal sealed class LabeledRow(double labelWidth, double minWidth) : Panel
    {
        private const double Gap = 6;
        private bool under;
        protected override Size MeasureOverride(Size available)
        {
            var (label, control) = (Children[0], Children[1]);
            ((Control)control).MinWidth = Math.Min(minWidth, available.Width);   // a fixed minimum must not push the control out of the card
            control.Measure(Size.Infinity);
            label.Measure(labelWidth > 0 ? new Size(labelWidth, double.PositiveInfinity) : Size.Infinity);
            var column = labelWidth > 0 ? labelWidth : label.DesiredSize.Width;
            under = column + control.DesiredSize.Width > available.Width;
            if (under) { label.Measure(available.WithHeight(double.PositiveInfinity)); control.Measure(available.WithHeight(double.PositiveInfinity)); }
            var (l, c) = (label.DesiredSize, control.DesiredSize);
            return under ? new Size(Math.Max(l.Width, c.Width), l.Height + Gap + c.Height) : new Size(column + c.Width, Math.Max(l.Height, c.Height));
        }
        protected override Size ArrangeOverride(Size size)
        {
            var (label, control) = (Children[0], Children[1]);
            var column = labelWidth > 0 ? labelWidth : label.DesiredSize.Width;
            var top = label.DesiredSize.Height;
            label.Arrange(under ? new Rect(0, 0, size.Width, top) : new Rect(0, 0, column, size.Height));
            control.Arrange(under ? new Rect(0, top + Gap, size.Width, control.DesiredSize.Height) : new Rect(column, 0, Math.Max(0, size.Width - column), size.Height));
            return size;
        }
    }
    internal static ComboBox Popup(string label, IEnumerable<FormOption> options, string? selected)
    {
        var items = options.ToArray();
        var combo = new ComboBox { ItemsSource = items, SelectedItem = items.FirstOrDefault(item => item.Id == selected), FontSize = 13, Padding = new Thickness(10, 5), MinWidth = 140, MaxWidth = 360, ItemTemplate = new Avalonia.Controls.Templates.FuncDataTemplate<FormOption>((option, _) => new TextBlock { Text = option?.Label }) };
        AutomationProperties.SetName(combo, label); return combo;
    }
    // Mac Form multi-line field: the caption above, up to seven lines of text.
    internal static (Border Row, TextBox Box) Paragraph(string caption, string value, bool captionShown = true)
    {
        var (element, box) = Field(caption, value, multiline: true, minHeight: 48); box.MaxHeight = 150;
        var stack = new StackPanel();
        if (captionShown) stack.Children.Add(Text(caption, 11, Muted, FontWeight.SemiBold, new Thickness(0, 0, 0, 6)));
        stack.Children.Add(element); return (Row(stack), box);
    }
}
