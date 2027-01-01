using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Input;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

// The in-app language picker (shared by the Linux 表示 page and the Android settings page): the OS language, or one of the supported locales by its own name.
// The choice is saved here and applied at once (AppLanguage.Apply): the host rebuilds its screens and comes back to the display page.
public static class SettingsLanguage
{
    public static Control Section(SettingsStore store)
    {
        var notice = new StackPanel();
        string? current = null;
        try { current = store.Load().Language; }
        catch (Exception error) { notice.Children.Add(Banner(LinuxStrings.SettingsPages_DisplayPage_1(UserError.Text(error)))); }
        var group = new GroupCard();
        var checks = new Dictionary<string, Control>();
        foreach (var (id, label) in new[] { ("", LinuxStrings.Language_System) }.Concat(AppLanguage.Choices.Select(choice => (choice.Id, choice.Autonym))))
        {
            var line = new Grid { Background = Avalonia.Media.Brushes.Transparent, Cursor = Hand, ColumnDefinitions = new ColumnDefinitions("*,Auto") };
            line.Children.Add(Text(label, 13)); var check = Glyph(Icons.Check, 16, Violet); check.Opacity = (current ?? "") == id ? 1 : 0; Grid.SetColumn(check, 1); line.Children.Add(check); checks[id] = check;
            AutomationProperties.SetName(line, label);
            void Choose()
            {
                notice.Children.Clear();
                try { store.Save(store.Load() with { Language = id.Length == 0 ? null : id }); foreach (var (key, mark) in checks) mark.Opacity = key == id ? 1 : 0; Avalonia.Threading.Dispatcher.UIThread.Post(() => AppLanguage.Apply(id.Length == 0 ? null : id)); }
                catch (Exception error) { notice.Children.Add(Banner(LinuxStrings.SettingsPages_DisplayPage_5(UserError.Text(error)))); }
            }
            line.PointerReleased += (_, args) => { if (args.InitialPressMouseButton == MouseButton.Left) Choose(); };
            KeyActivate(line, Choose);
            group.Add(Row(line));
        }
        var section = FormSection(LinuxStrings.Language_Heading, group);
        section.Children.Add(notice);
        return section;
    }
}
