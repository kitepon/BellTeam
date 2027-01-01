using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

// 設定「稼働中に数えない処理」 (a65): the approved entries with the Owner's 外す, and the proposals that wait for his Approval Box answer.
// Read on open, after a 外す, and again with backoff after a failed read while the page is open (読み直す reads at once).
public sealed partial class SettingsWindow
{
    private RunningExclusionList? exclusions;
    // stale-read.machine.json
    private readonly StaleRead exclusionsUnreadableRead = new();
    private bool exclusionsUnreadable { get => exclusionsUnreadableRead.Stale; set => exclusionsUnreadableRead.Stale = value; }
    internal RunningExclusionList? Exclusions => exclusions;

    private async Task LoadExclusionsAsync()
    {
        try { exclusions = await workspace.Management.Api.ListAsync(Token); exclusionsUnreadable = false; }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
        // A failed refresh is shown as unreadable even when an earlier list is kept (the page still shows that list with the failure line).
        catch (Exception error) { exclusionsUnreadable = RunningExclusions.Failure(error) != RunningExclusionsRead.OldServer; }
    }
    private string? MemberName(string botId) => workspace.Bots.FirstOrDefault(bot => bot.Id == botId) is { } bot ? bot.DisplayName is { Length: > 0 } shown ? shown : bot.Name : null;

    private async Task ExclusionsPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Exclusions); var area = new StackPanel(); page.Children.Add(area);
        page.Children.Insert(1, Text(RunningExclusions.Explain, 13, Secondary, null, new Thickness(4, 4, 4, 10)));
        // one-send.machine.json and stale-read.machine.json
        var reading = new OneSend(); var again = new OneSend();
        RunningExclusionsRead? failure = null; string? readError = null, note = null;  var attempt = 0; string? removing = null;
        var retryWait = new ReadRetry((failed, stop) => Task.Delay(LatticeChart.BackoffMs(failed), stop), token);
        void Render()
        {
            area.Children.Clear();
            if (note is not null) area.Children.Add(Banner(note));
            if (exclusions is null)
            {
                if (reading.Sending || failure is null && readError is null) { area.Children.Add(Loading(AppStrings.FeatureEditor_InitializeAsync_1)); return; }
                if (failure == RunningExclusionsRead.OldServer) { area.Children.Add(Text(RunningExclusions.OldServer, 14, Secondary, null, new Thickness(4, 6, 0, 0))); return; }
            }
            if (readError is not null)
            {
                var retry = Capsule(AppStrings.ApprovalsWindow_Toolbar_15, Brushes.Transparent, Violet, 8, 13, new Thickness(0, 4, 0, 4)); retry.HorizontalAlignment = HorizontalAlignment.Left; retry.Click += (_, _) => _ = ReadAsync();
                var failed = new StackPanel(); failed.Children.Add(Banner(AppStrings.SettingsExclusions_ExclusionsPageAsync_5((exclusions is null ? AppStrings.SettingsExclusions_ExclusionsPageAsync_3 : AppStrings.SettingsExclusions_ExclusionsPageAsync_4))));
                failed.Children.Add(Text(readError, 12, Secondary, null, new Thickness(0, 4, 0, 4))); failed.Children.Add(retry); area.Children.Add(failed);
            }
            if (exclusions is not { } list) return;
            var entries = RunningExclusions.Entries(list, MemberName); var pending = RunningExclusions.Pending(list, MemberName);
            if (entries.Count == 0 && pending.Count == 0) { area.Children.Add(FormSection(null, new GroupCard(Row(Text(RunningExclusions.Empty, 14, Secondary))))); return; }
            if (entries.Count > 0) { var group = new GroupCard(); foreach (var row in entries) group.Add(Row(ExclusionRow(row, removing, id => _ = RemoveAsync(id, row.Summary)))); area.Children.Add(FormSection(AppStrings.SettingsExclusions_ExclusionsPageAsync_6, group)); }
            if (pending.Count > 0) { var group = new GroupCard(); foreach (var row in pending) group.Add(Row(ExclusionRow(row, null, null))); area.Children.Add(FormSection(AppStrings.SettingsExclusions_ExclusionsPageAsync_7, group, AppStrings.SettingsExclusions_ExclusionsPageAsync_8)); }
        }
        // One read at a time: a read asked for while one runs is done once more after it; a waiting retry is cut short.
        async Task ReadAsync()
        {
            if (reading.Sending) { again.Sending = true; return; }
            retryWait.Cancel();
            do
            {
                reading.Sending = true; again.Sending = false; Render();
                try { exclusions = await workspace.Management.Api.ListAsync(token); exclusionsUnreadable = false; failure = null; readError = null; attempt = 0; }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
                catch (Exception error)
                {
                    failure = RunningExclusions.Failure(error);
                    readError = failure == RunningExclusionsRead.OldServer ? null : UserError.Text(error); exclusionsUnreadable = readError is not null;
                }
                reading.Sending = false; RefreshRows(); Render();
            } while (again.Sending);
            if (readError is not null) retryWait.Schedule(attempt++, ReadAsync);
        }
        // A failed read waits 1, 2, 4 … 30 s and tries again.Sending while the page is open; the page itself is ready after the first answer.
        async Task RemoveAsync(string id, string summary)
        {
            if (removing is not null) return;
            var ask = new ConfirmationWindow(AppStrings.SettingsExclusions_ExclusionsPageAsync_1, AppStrings.SettingsExclusions_ExclusionsPageAsync_2(summary), AppStrings.ApprovalsWindow_LinkPanel_8) { Owner = DialogOwner };
            if (ask.ShowDialog() != true) return;
            removing = id; note = null; Render();
            // Sent once; whatever the answer, the list is read again.Sending to show what the server holds.
            try { await workspace.Management.Api.RemoveAsync(id, token); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { note = RunningExclusions.RemoveFailure(error); }
            removing = null; await ReadAsync();
        }
        await ReadAsync();
    }

    private static UIElement ExclusionRow(RunningExclusionRow row, string? removing, Action<string>? remove)
    {
        var grid = new Grid(); grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(30) }); grid.ColumnDefinitions.Add(new ColumnDefinition()); grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        // An AI child seat wears the AI mark; a process the command prompt.
        var tile = Tile(row.Child ? "✦" : "", row.Child ? Color.FromRgb(0xAF, 0x52, 0xDE) : Color.FromRgb(0x8E, 0x8E, 0x93), 30, row.Child); tile.VerticalAlignment = VerticalAlignment.Top; grid.Children.Add(tile);
        var text = new StackPanel { Margin = new Thickness(12, 0, 8, 0) };
        text.Children.Add(Text(row.Summary, 14, Ink, FontWeights.SemiBold));
        if (row.Scope.Length > 0) text.Children.Add(Text(AppStrings.SettingsExclusions_ExclusionRow_1(row.Scope), 12, Secondary, null, new Thickness(0, 2, 0, 0)));
        text.Children.Add(Text(row.When, 12, Secondary, null, new Thickness(0, 2, 0, 0)));
        if (row.Reason is { } reason) text.Children.Add(Text(reason, 12.5, Muted, null, new Thickness(0, 4, 0, 0)));
        Grid.SetColumn(text, 1); grid.Children.Add(text);
        if (row.Id is { } id && remove is not null)
        {
            var button = Capsule(removing == id ? AppStrings.SettingsExclusions_ExclusionRow_2 : AppStrings.ApprovalsWindow_LinkPanel_8, Brushes.Transparent, Red, 8, 13, new Thickness(10, 4, 10, 4)); button.IsEnabled = removing is null; button.VerticalAlignment = VerticalAlignment.Center;
            System.Windows.Automation.AutomationProperties.SetName(button, AppStrings.LatticeStopsView_RowElement_10(row.Summary)); System.Windows.Automation.AutomationProperties.SetAutomationId(button, "exclusion-remove");
            button.Click += (_, _) => remove(id); Grid.SetColumn(button, 2); grid.Children.Add(button);
        }
        System.Windows.Automation.AutomationProperties.SetName(grid, row.Label);
        return grid;
    }
}
