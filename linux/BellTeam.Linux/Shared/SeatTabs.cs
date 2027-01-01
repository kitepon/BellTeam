using System.ComponentModel;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux;

// conversation/clone-chat.md "Apps": the All / main / clone tabs above the 1-on-1 log, shared by the Linux window and the Android shell. A tab filters the log and sets where the next send goes.
public sealed class SeatTabBar : ScrollViewer
{
    private readonly LinuxWorkspace model;
    private readonly StackPanel row = new() { Orientation = Orientation.Horizontal, Spacing = 6, HorizontalAlignment = HorizontalAlignment.Center, Margin = new Thickness(12, 4, 12, 6) };
    private ChatSeatTab[] drawn = [];
    protected override Type StyleKeyOverride => typeof(ScrollViewer);
    public SeatTabBar(LinuxWorkspace model)
    {
        this.model = model;
        Content = row; IsVisible = false;
        HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Hidden; VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled;
        model.PropertyChanged += (_, args) => { if (args.PropertyName is nameof(LinuxWorkspace.SeatTabs) or nameof(LinuxWorkspace.Selected)) SeatUi.Run(Update); };
    }
    public void Update()
    {
        var tabs = model.SeatTabs;
        if (tabs.SequenceEqual(drawn)) return;
        drawn = tabs; IsVisible = tabs.Length != 0; row.Children.Clear();
        foreach (var tab in tabs)
        {
            var button = new Button
            {
                Classes = { "plain" }, Content = tab.Label, FontSize = 14, FontWeight = FontWeight.SemiBold, Padding = new Thickness(14, 6), CornerRadius = new CornerRadius(99),
                Background = tab.Selected ? BellTheme.Violet : Brushes.White, Foreground = tab.Selected ? Brushes.White : BellTheme.Muted, BorderBrush = tab.Selected ? BellTheme.Violet : BellTheme.Line, BorderThickness = new Thickness(1)
            };
            AutomationProperties.SetName(button, tab.Label); AutomationProperties.SetItemStatus(button, tab.Selected ? "selected" : "");
            button.Click += (_, _) => _ = model.SelectSeatAsync(tab.Seat);
            row.Children.Add(button);
        }
    }
}

// The composer's "send to" line while the tabs are shown.
public sealed class SeatTargetLine : TextBlock
{
    protected override Type StyleKeyOverride => typeof(TextBlock);
    public SeatTargetLine(LinuxWorkspace model)
    {
        FontSize = 13; FontWeight = FontWeight.SemiBold; Foreground = BellTheme.Violet; HorizontalAlignment = HorizontalAlignment.Center; Margin = new Thickness(0, 0, 0, 8); IsVisible = false;
        void Update() { IsVisible = model.HasCloneTabs; Text = IsVisible ? model.SendTargetLabel : ""; }
        model.PropertyChanged += (_, args) => { if (args.PropertyName is nameof(LinuxWorkspace.SendTargetLabel) or nameof(LinuxWorkspace.Selected)) SeatUi.Run(Update); };
    }
}

internal static class SeatUi
{
    public static void Run(Action action) { if (Dispatcher.UIThread.CheckAccess()) action(); else Dispatcher.UIThread.Post(action); }
}
