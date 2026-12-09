using Avalonia.Controls;
using Avalonia.LogicalTree;
using BellTeam.Core;
using Xunit;

namespace BellTeam.Linux;

// The room and member groups of the list fold, and the fold is kept in LocalSettings (default: both open).
[Collection("SettingsDirectory")]
public sealed class SidebarGroupsTests
{
    [Fact]
    public void BothGroupsStartOpenAFoldIsSavedAndASecondPressOpensItAgain()
    {
        var home = Path.Combine(Path.GetTempPath(), "sb-" + Guid.NewGuid()); var old = Environment.GetEnvironmentVariable("XDG_DATA_HOME");
        Environment.SetEnvironmentVariable("XDG_DATA_HOME", home);
        try
        {
            SidebarGroups.Reset();
            Assert.False(SidebarGroups.IsFolded("rooms")); Assert.False(SidebarGroups.IsFolded("members"));
            SidebarGroups.Toggle("rooms");
            Assert.True(SidebarGroups.IsFolded("rooms")); Assert.False(SidebarGroups.IsFolded("members"));
            SidebarGroups.Reset();   // as after a restart
            Assert.Equal(["rooms"], new SettingsStore(SettingsStore.UserDirectory).Load().CollapsedGroups);
            Assert.True(SidebarGroups.IsFolded("rooms"));
            SidebarGroups.Toggle("rooms"); SidebarGroups.Reset();
            Assert.False(SidebarGroups.IsFolded("rooms"));
        }
        finally { Environment.SetEnvironmentVariable("XDG_DATA_HOME", old); SidebarGroups.Reset(); if (Directory.Exists(home)) Directory.Delete(home, true); }
    }

    [Fact]
    public async Task AFoldedHeaderShowsTheCountAndTheWaitingBadgeAndAPressCallsBack() => await Ui.Run(async () =>
    {
        var home = Path.Combine(Path.GetTempPath(), "sb-" + Guid.NewGuid()); var old = Environment.GetEnvironmentVariable("XDG_DATA_HOME");
        Environment.SetEnvironmentVariable("XDG_DATA_HOME", home);
        try
        {
            SidebarGroups.Reset(); SidebarGroups.Toggle("members");
            var changed = 0;
            var header = (Button)SidebarGroups.Header("members", "メンバー", 12, 2, () => changed++, new Avalonia.Thickness(0));
            var texts = header.GetLogicalDescendants().OfType<TextBlock>().Select(t => t.Text).ToArray();
            Assert.Contains("12", texts); Assert.Contains("2", texts);
            header.RaiseEvent(new Avalonia.Interactivity.RoutedEventArgs(Button.ClickEvent));
            Assert.Equal(1, changed); Assert.False(SidebarGroups.IsFolded("members"));
        }
        finally { Environment.SetEnvironmentVariable("XDG_DATA_HOME", old); SidebarGroups.Reset(); if (Directory.Exists(home)) Directory.Delete(home, true); }
        await Task.CompletedTask;
    });
}
