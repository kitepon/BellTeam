using Tmds.DBus.Protocol;
using Xunit;

namespace BellTeam.Linux.Tests;

public sealed class SystemMotionTests
{
    [Fact]
    public void PortalValuesTurnMotionOffAndOnAndReachTheGraph()
    {
        var saved = SystemMotion.Reduced;
        try
        {
            SystemMotion.Apply("org.freedesktop.appearance", "reduced-motion", VariantValue.UInt32(1));
            SystemMotion.Apply("org.gnome.desktop.interface", "enable-animations", VariantValue.Bool(true));
            Assert.True(saved());
            SystemMotion.Apply("org.freedesktop.appearance", "reduced-motion", VariantValue.UInt32(0));
            Assert.False(saved());
            SystemMotion.Apply("org.gnome.desktop.interface", "enable-animations", VariantValue.Bool(false));
            Assert.True(saved());
            SystemMotion.Apply("org.gnome.desktop.interface", "enable-animations", VariantValue.Bool(true));

            SystemMotion.Reduced = () => true;
            var graph = new WorkGraphCanvas();
            graph.Frame(0);
            Assert.True(graph.Model.ReduceMotion);
        }
        finally { SystemMotion.Reduced = saved; }
    }
}
