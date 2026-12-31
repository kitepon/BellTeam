using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;

namespace BellTeam.Linux;

// Mac targetPicker, shared by the Linux composer and the Android one: the room's recipient (デフォルト / 自動判定 / 全員, or members). Ticking a member keeps the menu open so several can be chosen in a row (Owner 2026-12-04); a mode or a tap outside closes it.
public sealed class ReplyTargetButton : Button
{
    private readonly LinuxWorkspace model;
    private readonly TextBlock label = new() { FontSize = 14, FontWeight = FontWeight.SemiBold, Foreground = BellTheme.Violet, VerticalAlignment = VerticalAlignment.Center };
    public ReplyTargetButton(LinuxWorkspace model)
    {
        this.model = model;
        // A Grid so that long member names end in an ellipsis in a narrow conversation.
        label.TextTrimming = TextTrimming.CharacterEllipsis;
        var chevron = Icons.Draw(Icons.ChevronDown, 10, BellTheme.Violet);
        var content = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto"), ColumnSpacing = 6, Children = { Icons.Draw(Icons.Send, 14, BellTheme.Violet), label, chevron } };
        Grid.SetColumn(label, 1); Grid.SetColumn(chevron, 2);
        Classes.Add("plain"); Padding = default; HorizontalAlignment = HorizontalAlignment.Center; Margin = new Thickness(0, 0, 0, 8); IsVisible = false; Background = Brushes.Transparent;
        Content = new Border { Background = new SolidColorBrush(Color.Parse("#BFE8E0FF")), CornerRadius = new CornerRadius(99), Padding = new Thickness(11, 7), Child = content };
        AutomationProperties.SetName(this, LinuxStrings.MainWindow_BuildReplyTarget_1); Click += (_, _) => BuildMenu().ShowAt(this);
    }
    public void Update() { IsVisible = model.IsRoom; label.Text = model.ReplyTargetLabel; }
    internal MenuFlyout BuildMenu()
    {
        var menu = new MenuFlyout { Placement = PlacementMode.Top };
        var checks = new List<(MenuItem Item, Func<bool> On)>();
        MenuItem Item(string header, Func<bool> on, bool stays, Action click)
        {
            var item = new MenuItem { Header = header, ToggleType = MenuItemToggleType.CheckBox, IsChecked = on(), StaysOpenOnClick = stays };
            item.Click += (_, _) => { click(); foreach (var (other, state) in checks) other.IsChecked = state(); }; checks.Add((item, on)); return item;
        }
        foreach (var mode in new[] { RoomSendMode.Default, RoomSendMode.Auto, RoomSendMode.All }) menu.Items.Add(Item(model.ModeLabel(mode), () => model.SendMode == mode, false, () => model.SetSendMode(mode)));
        foreach (var member in model.ReplyMembers.ToArray()) menu.Items.Add(Item(member.Name, () => member.Selected, true, () => model.ToggleReplyMember(member)));
        return menu;
    }
}
