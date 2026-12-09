using System.IO;
using BellTeam.App;

namespace BellTeam.Tests;

public sealed class SidebarFoldTests
{
    [Fact]
    public void BothListsAreOpenByDefaultAndKeepTheirOwnState()
    {
        SidebarFold.Directory = Path.Combine(Path.GetTempPath(), "bell-fold-" + Guid.NewGuid().ToString("N"));
        Assert.True(SidebarFold.IsExpanded(true)); Assert.True(SidebarFold.IsExpanded(false));
        SidebarFold.Set(true, false);
        Assert.False(SidebarFold.IsExpanded(true)); Assert.True(SidebarFold.IsExpanded(false));
        SidebarFold.Set(false, false); SidebarFold.Set(true, true);
        Assert.True(SidebarFold.IsExpanded(true)); Assert.False(SidebarFold.IsExpanded(false));
    }
}
