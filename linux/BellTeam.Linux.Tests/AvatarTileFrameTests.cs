using Avalonia;
using Avalonia.Controls;
using Avalonia.Media;
using Avalonia.Media.Imaging;

namespace BellTeam.Linux;

public sealed class AvatarTileFrameTests
{
    // The picture must not paint over the frame at the rounded corners (the white frame of the profile's small image).
    [Fact]
    public Task ThePictureStaysInsideTheFrameAtTheCorners() => Ui.Run(() =>
    {
        var tile = new AvatarTile { Width = 152, Height = 152, BorderBrush = Brushes.White, BorderThickness = new Thickness(2) };
        var size = new Size(152, 152);
        using var red = new RenderTargetBitmap(new PixelSize(152, 152), new Vector(96, 96));
        using (var draw = red.CreateDrawingContext()) draw.FillRectangle(Brushes.Red, new Rect(size));
        ((Grid)((Border)tile.Child!).Child!).Children.OfType<Image>().Single().Source = red;
        tile.Measure(size); tile.Arrange(new Rect(size));
        using var bitmap = new RenderTargetBitmap(new PixelSize(152, 152), new Vector(96, 96));
        bitmap.Render(tile);
        var middle = new byte[4];
        var center = System.Runtime.InteropServices.GCHandle.Alloc(middle, System.Runtime.InteropServices.GCHandleType.Pinned);
        try { bitmap.CopyPixels(new PixelRect(76, 76, 1, 1), center.AddrOfPinnedObject(), 4, 4); } finally { center.Free(); }
        Assert.True(middle[1] < 80, $"picture not drawn: {string.Join(",", middle)}");
        // 45 degrees on the middle of the 2px stroke of the top left corner.
        var at = (int)(152 * .31 - (152 * .31 - 1) * Math.Sqrt(.5));
        var pixel = new byte[4];
        var handle = System.Runtime.InteropServices.GCHandle.Alloc(pixel, System.Runtime.InteropServices.GCHandleType.Pinned);
        try { bitmap.CopyPixels(new PixelRect(at, at, 1, 1), handle.AddrOfPinnedObject(), 4, 4); } finally { handle.Free(); }
        Assert.True(pixel[0] > 180 && pixel[1] > 180 && pixel[2] > 180, $"frame at {at}: {string.Join(",", pixel)}");
        return Task.CompletedTask;
    });
}
