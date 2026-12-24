using System.Reflection;
using Avalonia;
using Avalonia.Controls;
using Xunit;

namespace BellTeam.Linux;

// A ScrollViewer subclass that keeps its own style key gets no template and cannot scroll (Android links these screen files).
public sealed class ScrollViewerStyleKeyTests
{
    [Fact]
    public void EveryScrollViewerSubclassUsesTheScrollViewerTheme() => Assert.Empty(typeof(ServerGuideView).Assembly.GetTypes()
        .Where(type => type.IsSubclassOf(typeof(ScrollViewer)))
        .Where(type => type.GetProperty("StyleKeyOverride", BindingFlags.Instance | BindingFlags.NonPublic)!.DeclaringType == typeof(StyledElement))
        .Select(type => type.Name));
}
