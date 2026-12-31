using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using BellTeam.App;
using Xunit;

namespace BellTeam.Tests;

public sealed class ChoiceRowTests
{
    [Fact]
    public void TheListGoesUnderTheLabelOnlyWhenBothDoNotFit()
    {
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try
            {
                foreach (var (width, stacked) in new[] { (200d, true), (600d, false) })
                {
                    var list = new ComboBox { ItemsSource = new[] { "So wie ich schreibe" }, SelectedIndex = 0 };
                    var row = new ChoiceRow("Sprache der KIs", list);
                    row.Measure(new Size(width, double.PositiveInfinity)); row.Arrange(new Rect(row.DesiredSize));
                    var label = LayoutInformation.GetLayoutSlot((FrameworkElement)row.Children[0]); var slot = LayoutInformation.GetLayoutSlot(list);
                    Assert.True(label.Width > 60, "the label is readable");
                    Assert.True(slot.Right <= width, "the list is not cut");
                    Assert.Equal(stacked, slot.Top >= label.Bottom);
                }
            }
            catch (Exception error) { failure = error; }
        });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join();
        Assert.Null(failure);
    }
}
