using Avalonia.Media.Imaging;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux;

// Workspace's image work on Avalonia: decoded Bitmaps, PNG bytes for a pasted image.
public sealed class AvaloniaImageCodec : IImageCodec<Bitmap>
{
    public static readonly AvaloniaImageCodec Instance = new();
    public Task<Bitmap> DecodeAsync(byte[] bytes) => Task.Run(() => { using var stream = new MemoryStream(bytes); return new Bitmap(stream); });
    // F14: a chat card shows a 230-wide picture, so it is decoded at twice that width instead of full size (the viewer keeps the full decode).
    public Task<Bitmap> DecodeToWidthAsync(byte[] bytes, int width) => Task.Run(() => { using var stream = new MemoryStream(bytes); return Bitmap.DecodeToWidth(stream, width); });
    // The avatar flows need an image; the draft takes any file (below).
    public async Task<(ImageAttachment Data, Bitmap Preview)> ReadImageAsync(string path)
    {
        var data = await ImageFile.ReadAsync(path);
        return (data, await DecodeAsync(data.Bytes));
    }
    // A draft attachment: an image gets its preview, any other file none.
    public async Task<(ImageAttachment Data, Bitmap? Preview)> ReadAsync(string path)
    {
        var data = await ImageFile.ReadAsync(path);
        return (data, data.Mime.StartsWith("image/", StringComparison.Ordinal) ? await DecodeAsync(data.Bytes) : null);
    }
    // The pasted bitmap is ours alone, so it stays valid as the draft's preview after the clipboard changes.
    public (byte[] Png, Bitmap Preview) Pasted(Bitmap image) { using var stream = new MemoryStream(); image.Save(stream, new PngBitmapEncoderOptions()); return (stream.ToArray(), image); }
}

// The shared Workspace (BellTeam.Core) with Avalonia images. The Background post runs after the layout and Loaded jobs
// of the first page's cards, which read Opening when they load.
public sealed class LinuxWorkspace : Workspace<Bitmap>
{
    // A member's accent follows the picture, which arrives after the roster: whoever painted with it repaints.
    public event Action? AccentsChanged;
    public LinuxWorkspace(Func<Uri, BellApi>? apiFactory = null, Func<Uri, Task>? prepareConnection = null, Func<int, CancellationToken, Task>? retryDelay = null)
        : base(AvaloniaImageCodec.Instance, action => Dispatcher.UIThread.Post(action, DispatcherPriority.Background), apiFactory, prepareConnection, retryDelay)
        => RosterChanged += () => _ = ReadTonesAsync();
    private async Task ReadTonesAsync()
    {
        var members = Conversations.Where(entry => entry.Bot is not null).Select(entry => (entry.Bot!.Id, entry.AvatarUrl));
        await BellColors.ReadTonesAsync(Server, members, AvatarAsync, () => AccentsChanged?.Invoke());
    }
}
