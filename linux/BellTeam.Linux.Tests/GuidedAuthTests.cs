using System.Text.Json;
using Avalonia.Controls;
using Avalonia.LogicalTree;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Linux;

// Guided sign-in (server-setup-guide-ux §3.5): the steps first, the terminal folded unless the steps cannot carry the login.
public sealed class GuidedAuthTests
{
    private static AuthenticationState State(string status, string? stage, bool terminal) => JsonSerializer.Deserialize<AuthenticationState>(
        "{\"status\":\"" + status + "\",\"session_id\":\"s1\""
        + (stage is null ? "" : ",\"auth_ui\":{\"schema\":\"aiterm.auth-ui.v1\",\"stage\":\"" + stage + "\",\"input\":\"authorization_code\",\"url\":\"https://example.com/login\"}")
        + (terminal ? ",\"terminal\":{\"screen\":\"\",\"cols\":80,\"rows\":24,\"seq\":1,\"alive\":true,\"redacted\":false}" : "") + "}", BellApi.Json)!;

    [Theory]
    [InlineData("waiting", "paste_code", false)]
    [InlineData("waiting", "unavailable", true)]
    [InlineData("failed", "paste_code", true)]
    [InlineData("waiting", null, true)]
    public Task TheTerminalIsFoldedUnlessTheStepsCannotCarryTheLogin(string status, string? stage, bool expanded) => Ui.Run(() =>
    {
        var panel = new GuidedAuthPanel(_ => { }, (_, _) => { }, (_, _) => Task.CompletedTask, _ => Task.CompletedTask, _ => { });
        panel.Update(State(status, stage, terminal: true), enabled: true, canReply: true);
        Assert.Equal(expanded, Assert.Single(panel.GetLogicalDescendants().OfType<Expander>()).IsExpanded);
        return Task.CompletedTask;
    });

    [Fact]
    public Task APasteStepOffersThePageTheCodeAndASubmitThatWaitsForText() => Ui.Run(() =>
    {
        var panel = new GuidedAuthPanel(_ => { }, (_, _) => { }, (_, _) => Task.CompletedTask, _ => Task.CompletedTask, _ => { });
        panel.Update(State("waiting", "paste_code", terminal: true), enabled: true, canReply: true);
        var buttons = panel.GetLogicalDescendants().OfType<Button>().ToDictionary(button => button.Name ?? Guid.NewGuid().ToString());
        Assert.Superset(new HashSet<string> { "harness-auth-link", "harness-auth-copy-url", "harness-auth-paste", "harness-auth-submit" }, buttons.Keys.ToHashSet());
        Assert.False(buttons["harness-auth-submit"].IsEnabled);
        panel.GetLogicalDescendants().OfType<TextBox>().Single(box => box.Name == "harness-auth-input").Text = " abc ";
        Avalonia.Threading.Dispatcher.UIThread.RunJobs();
        Assert.True(buttons["harness-auth-submit"].IsEnabled);
        return Task.CompletedTask;
    });

    // OpenCode: the reply is the page address, and a login nobody started shows no wait for the browser.
    [Theory]
    [InlineData("blocked", "waiting", false)]
    [InlineData("waiting", "waiting", true)]
    [InlineData("waiting", "paste_code", false)]
    public Task TheBrowserWaitShowsOnlyForARunningLoginAndOpenCodeAsksForTheAddress(string status, string stage, bool waits) => Ui.Run(() =>
    {
        var panel = new GuidedAuthPanel(_ => { }, (_, _) => { }, (_, _) => Task.CompletedTask, _ => Task.CompletedTask, _ => { }) { PastesAddress = true };
        panel.Update(State(status, stage, terminal: true), enabled: true, canReply: true);
        var shown = panel.GetLogicalDescendants().OfType<TextBlock>().Select(text => text.Text).ToArray();
        Assert.Equal(waits, shown.Contains(LinuxStrings.GuidedAuth_WaitingBrowser));
        if (stage == "paste_code") Assert.Superset(new HashSet<string?> { LinuxStrings.GuidedAuth_AddressCopy, LinuxStrings.GuidedAuth_AddressPasteTitle }, shown.ToHashSet());
        return Task.CompletedTask;
    });

    [Theory]
    [InlineData("server-installation.md", "## 自分で進める")]
    [InlineData("server-installation.en.md", "## Set It Up Yourself")]
    public void TheAppShowsOnlyTheStepsBelowTheMarkerWithFullLinks(string document, string first)
    {
        var shown = ServerGuideView.ManualSteps(EmbeddedAsset.Text(document));
        Assert.StartsWith(first, shown);
        Assert.DoesNotContain("<!--", shown);
        Assert.All(System.Text.RegularExpressions.Regex.Matches(shown, @"\]\(([^)]+)\)"), link => Assert.StartsWith("https://", link.Groups[1].Value));
    }
}
