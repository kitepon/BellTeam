using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class ExportTests
{
    // Sends each chunk after a pause; with no chunk left it either ends or stays silent.
    private sealed class Paced(string[] chunks, TimeSpan pause, bool silentAtEnd) : Stream
    {
        private int next, sent;
        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken token = default)
        {
            if (next == chunks.Length)
            {
                if (silentAtEnd) await Task.Delay(Timeout.Infinite, token);
                return 0;
            }
            if (sent == 0) await Task.Delay(pause, token);
            var bytes = Encoding.UTF8.GetBytes(chunks[next]);
            var count = Math.Min(buffer.Length, bytes.Length - sent);
            bytes.AsMemory(sent, count).CopyTo(buffer);
            sent += count;
            if (sent == bytes.Length) { next++; sent = 0; }
            return count;
        }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    }

    private const string Head = """{"format":"bellteam.conversation.v1","messages":[""";

    // Saves over a file that already exists; returns its content, the number of files in the folder and the failure.
    private static async Task<(string Saved, int Files, Exception? Error)> Export(Stream body)
    {
        using var api = new BellApi(new("http://localhost/"), new StubHandler((_, _) => Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StreamContent(body) { Headers = { ContentType = new MediaTypeHeaderValue("application/json") } }
        }))) { ExportSilenceLimit = TimeSpan.FromSeconds(2) };
        var folder = Directory.CreateTempSubdirectory().FullName;
        try
        {
            var path = Path.Combine(folder, "export.json");
            await File.WriteAllTextAsync(path, "old");
            var error = await Record.ExceptionAsync(() => api.ExportAsync(new("bot-bell", false), path));
            return (await File.ReadAllTextAsync(path), Directory.GetFiles(folder).Length, error);
        }
        finally { Directory.Delete(folder, true); }
    }

    [Fact]
    public async Task SteadyDataLongerThanTheSilenceLimitIsSaved()
    {
        // 6 pauses of 0.5 s: 3 s in all against a 2 s silence limit. The long text is one token larger than a read block.
        string[] chunks = [Head, "\"", new string('a', 70000), new string('b', 70000), "\"", "]}"];
        var (saved, files, error) = await Export(new Paced(chunks, TimeSpan.FromMilliseconds(500), false));
        Assert.Null(error);
        Assert.Equal(string.Concat(chunks), saved);
        Assert.Equal(1, files);
    }

    [Theory]
    [InlineData(true, Head)]
    [InlineData(false, Head)]
    [InlineData(false, """{"format":"other","messages":[]}""")]
    public async Task SilentCutOrForeignAnswerLeavesTheOldFileOnly(bool silent, string body)
    {
        var (saved, files, error) = await Export(new Paced([body], TimeSpan.Zero, silent));
        Assert.NotNull(error);
        Assert.Equal("old", saved);
        Assert.Equal(1, files);
    }
}
