using Avalonia.Controls;
using Avalonia.Media;
using BellTeam.Core;
using Avalonia.Media.Imaging;

namespace BellTeam.Linux;

internal static class AttachmentTile
{
    // A draft attachment: the image preview, or the file name for a file that is not an image.
    public static Control Content(AttachmentPreview<Bitmap> item, double size) => new Grid
    {
        Width = size, Height = size, Background = new SolidColorBrush(Color.FromArgb(0x1A, 0x80, 0x80, 0x80)),
        Children = { new TextBlock { Text = item.Name, FontSize = 10, Margin = new Avalonia.Thickness(4), TextWrapping = TextWrapping.Wrap, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = Avalonia.Layout.VerticalAlignment.Center, HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Center }, new Image { Source = item.Preview, Stretch = Stretch.UniformToFill } },
    };
}
