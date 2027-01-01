using System.Net;
using System.Text;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Threading;
using Avalonia.VisualTree;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Linux;

// The title of a page opened from inside a settings page reads in full beside, or under, the back control.
public sealed class SubPageTitleTests
{
    private sealed class Server : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var body = request.RequestUri!.AbsolutePath switch
            {
                "/api/session" => """{"authenticated":true,"authMode":"local"}""",
                "/api/setup" => """{"phase":"ready","harnesses":[],"complete":true}""",
                "/api/bots" => """{"bots":[]}""",
                "/api/rooms" => """{"rooms":[]}""",
                "/api/queue" => """{"items":[]}""",
                _ => null
            };
            return Task.FromResult(body is null ? new HttpResponseMessage(HttpStatusCode.NotFound) : new HttpResponseMessage { Content = new StringContent(body, Encoding.UTF8, "application/json") });
        }
    }

    [Theory]
    [InlineData("de-DE", 556)]   // the narrowest app window leaves this page about 250 px
    [InlineData("ja-JP", 556)]
    [InlineData("de-DE", 1100)]
    public Task TheTitleIsNotCut(string language, double width) => Ui.Run(async () =>
    {
        var previous = System.Globalization.CultureInfo.CurrentUICulture;
        System.Globalization.CultureInfo.CurrentUICulture = new(language);
        try
        {
            using var workspace = new LinuxWorkspace(origin => new BellApi(origin, new Server()));
            await workspace.ConnectAsync("http://localhost:1/", listen: false);
            var settings = new SettingsWindow(workspace) { MinWidth = 0, Width = width, Height = 600 }; settings.Show();
            await settings.InitializeAsync(SettingsPage.Ai);
            for (var round = 0; round < 20; round++) { Dispatcher.UIThread.RunJobs(); await Task.Delay(10); }
            var text = LinuxStrings.SettingsEditors_RefreshRows_1;
            typeof(SettingsWindow).GetMethod("ShowSubPage", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!.Invoke(settings, [text, new Border(), (Action)(() => { })]);
            Dispatcher.UIThread.RunJobs(); settings.UpdateLayout();
            var title = settings.GetVisualDescendants().OfType<TextBlock>().Single(block => block.Text == text && block.IsEffectivelyVisible);
            var bar = title.GetVisualAncestors().OfType<Grid>().First(grid => grid.GetVisualParent() is Grid);
            // All of the text, wrapped at the width it got, is inside the bar.
            var whole = new TextBlock { Text = text, FontSize = title.FontSize, FontWeight = title.FontWeight, FontFamily = title.FontFamily, TextWrapping = title.TextWrapping };
            whole.Measure(new Size(title.Bounds.Width, double.PositiveInfinity));
            var bottom = title.TranslatePoint(new(0, whole.DesiredSize.Height), bar)!.Value.Y;
            Assert.True(bottom <= bar.Bounds.Height + 0.5, $"title needs to end at {bottom}, the bar ends at {bar.Bounds.Height}");
            settings.Close();
        }
        finally { System.Globalization.CultureInfo.CurrentUICulture = previous; }
    });
}
