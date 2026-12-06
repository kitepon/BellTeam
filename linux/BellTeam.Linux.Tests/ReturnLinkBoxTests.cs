using Avalonia.Controls;
using Avalonia.Interactivity;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;

namespace BellTeam.Linux;

public sealed class ReturnLinkBoxTests
{
    [Fact]
    public Task PassesThePastedTextUntouchedAndShowsTheRefusalSentence() => Ui.Run(async () =>
    {
        string? taken = null; string? answer = null;
        var box = ReturnLinkBox.Create(text => { taken = text; return Task.FromResult(answer); });
        var window = new Window { Content = box, Width = 500, Height = 300 };
        window.Show();
        try
        {
            window.GetVisualDescendants().OfType<TextBox>().Single().Text = "  https://x/join/a#lbr1:abc  ";
            Press();
            Assert.Equal("https://x/join/a#lbr1:abc", taken);   // trimmed, never parsed
            Assert.DoesNotContain(Shown(), line => line == LocalFormText.Failure("request_gone"));
            answer = "request_gone"; Press();
            await Task.Delay(50); Dispatcher.UIThread.RunJobs();
            Assert.Contains(Shown(), line => line == LocalFormText.Failure("request_gone"));
        }
        finally { window.Close(); }

        void Press() { window.GetVisualDescendants().OfType<Button>().Single().RaiseEvent(new RoutedEventArgs(Button.ClickEvent)); Dispatcher.UIThread.RunJobs(); }
        IEnumerable<string?> Shown() => window.GetVisualDescendants().OfType<TextBlock>().Select(text => text.Text);
    });
}
