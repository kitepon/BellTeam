using System.Windows.Controls;
using BellTeam.App;
using Xunit;

namespace BellTeam.Tests;

public sealed class SelectionLayerTests
{
    // screen-spec "Selectable text": a touch press-and-hold selects the word under the finger.
    [Fact]
    public void AHeldWordIsTheRunOfOneScript()
    {
        Exception? failure = null;
        var thread = new Thread(() =>
        {
            try
            {
                var layer = new SelectionLayer { Text = "月額300円でBell課金します。" };
                foreach (var (at, word) in new[] { (0, "月額"), (3, "300"), (5, "円"), (6, "で"), (8, "Bell"), (11, "課金"), (14, "します"), (16, "。") })
                {
                    layer.Select(0, 0); layer.SelectWord(at); Assert.Equal(word, layer.SelectedText);
                }
                layer.Select(0, 0); layer.SelectWord(-1); layer.SelectWord(layer.Text.Length); Assert.Equal("", layer.SelectedText);
            }
            catch (Exception error) { failure = error; }
        });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join();
        Assert.Null(failure);
    }
}
