using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.VisualTree;

namespace BellTeam.Linux;

public sealed class SeatCapabilitiesViewTests
{
    [Fact]
    public Task RefreshKeepsSeatLivenessSeparateFromOperationSupport() => Ui.Run(() =>
    {
        var view = new SeatCapabilitiesView();
        view.ShowSnapshot("Seat", "Live", "Operations", [("History", "Supported")]);
        view.ShowLoading("Reading");
        view.ShowUnavailable("No observation");
        Assert.Equal("No observation", Assert.Single(view.GetVisualDescendants().OfType<TextBlock>()).Text);
        view.ShowSnapshot("Seat", "Asleep", "Operations",
            [("History", "Supported"), ("Approval", "Unsupported"), ("Mode", "Unavailable")]);

        var texts = view.GetVisualDescendants().OfType<TextBlock>().ToArray();
        Assert.Equal("Asleep", Assert.Single(texts, label => AutomationProperties.GetAutomationId(label) == "seat-liveness").Text);
        Assert.Equal(new[] { "Seat", "Asleep", "Operations", "History", "Supported", "Approval", "Unsupported", "Mode", "Unavailable" },
            texts.Select(label => label.Text));
        Assert.Empty(view.GetVisualDescendants().OfType<Button>());
        return Task.CompletedTask;
    });
}
