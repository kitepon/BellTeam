using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

// 設定「稼働中に数えない処理」 (a65): the approved entries with the Owner's 外す, and the proposals that wait for his Approval Box answer.
// Read on open and after a 外す; a failed read is read again 1, 2, 4 … 30 s while the page is open (読み直す reads at once).
public sealed partial class SettingsWindow
{
    private string? MemberName(string botId) => workspace.Bots.FirstOrDefault(bot => bot.Id == botId)?.DisplayName;

    private async Task ExclusionsPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Exclusions); var area = new StackPanel(); page.Children.Add(area);
        page.Children.Insert(1, Text(RunningExclusions.Explain, 13, Secondary, null, new Thickness(4, 4, 4, 10)));
        RunningExclusionList? list = null; RunningExclusionsRead? failure = null; string? readError = null, note = null, confirming = null, removing = null; bool reading = false, again = false; var attempt = 0;
        CancellationTokenSource? wait = null;
        void Render()
        {
            area.Children.Clear();
            if (note is not null) area.Children.Add(Banner(note));
            if (list is null)
            {
                if (reading || failure is null && readError is null) { area.Children.Add(Loading(LinuxStrings.FeatureEditor_InitializeAsync_1)); return; }
                if (failure == RunningExclusionsRead.OldServer) { area.Children.Add(Text(RunningExclusions.OldServer, 14, Secondary, null, new Thickness(4, 6, 0, 0))); return; }
            }
            if (readError is not null)
            {
                var retry = Capsule(LinuxStrings.Memory_Reload, Brushes.Transparent, Violet, 8, 13, new Thickness(0, 4, 0, 4)); retry.HorizontalAlignment = Avalonia.Layout.HorizontalAlignment.Left; retry.Click += (_, _) => _ = ReadAsync();
                var failed = new StackPanel(); failed.Children.Add(Banner(list is null ? LinuxStrings.Exclusions_Unreadable : LinuxStrings.Exclusions_Stale));
                failed.Children.Add(Text(readError, 12, Secondary, null, new Thickness(0, 4, 0, 4))); failed.Children.Add(retry); area.Children.Add(failed);
            }
            if (list is null) return;
            var entries = RunningExclusions.Entries(list, MemberName); var pending = RunningExclusions.Pending(list, MemberName);
            if (entries.Count == 0 && pending.Count == 0) { area.Children.Add(FormSection(null, new GroupCard(Row(Text(RunningExclusions.Empty, 14, Secondary))))); return; }
            if (entries.Count > 0) { var group = new GroupCard(); foreach (var row in entries) group.Add(Row(ExclusionRow(row, removing, confirming, Ask, id => _ = RemoveAsync(id)))); area.Children.Add(FormSection(LinuxStrings.Exclusions_Entries, group)); }
            if (pending.Count > 0) { var group = new GroupCard(); foreach (var row in pending) group.Add(Row(ExclusionRow(row, null, null, null, null))); area.Children.Add(FormSection(LinuxStrings.Exclusions_Pending, group, LinuxStrings.Exclusions_PendingNote)); }
        }
        // Two presses, like every removal here: the first asks in the row, the second sends once.
        void Ask(string id) { confirming = confirming == id ? null : id; Render(); }
        // One read at a time: a read asked for while one runs is done once more after it; a waiting retry is cut short.
        async Task ReadAsync()
        {
            if (reading) { again = true; return; }
            wait?.Cancel();
            do
            {
                reading = true; again = false; Render();
                try { list = await workspace.Management.Api.ListAsync(token); failure = null; readError = null; attempt = 0; }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
                catch (Exception error) { failure = RunningExclusions.Failure(error); readError = failure == RunningExclusionsRead.OldServer ? null : UserError.Text(error); }
                reading = false; Render();
            } while (again);
            if (readError is not null) _ = RetryAsync();
        }
        async Task RetryAsync()
        {
            var pause = wait = CancellationTokenSource.CreateLinkedTokenSource(token);
            try { await Task.Delay(LatticeChart.BackoffMs(attempt++), pause.Token); } catch (OperationCanceledException) { return; }
            await ReadAsync();
        }
        async Task RemoveAsync(string id)
        {
            if (removing is not null) return;
            removing = id; confirming = null; note = null; Render();
            // Sent once; whatever the answer, the list is read again to show what the server holds.
            try { await workspace.Management.Api.RemoveAsync(id, token); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { note = RunningExclusions.RemoveFailure(error); }
            removing = null; await ReadAsync();
        }
        await ReadAsync();
    }

    private static Control ExclusionRow(RunningExclusionRow row, string? removing, string? confirming, Action<string>? ask, Action<string>? remove)
    {
        var grid = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto") };
        var text = new StackPanel { Margin = new Thickness(0, 0, 8, 0) };
        text.Children.Add(Text(row.Summary, 14, Ink, FontWeight.SemiBold));
        if (row.Scope.Length > 0) text.Children.Add(Text(LinuxStrings.Exclusions_Row(row.Scope), 12, Secondary, null, new Thickness(0, 2, 0, 0)));
        text.Children.Add(Text(row.When, 12, Secondary, null, new Thickness(0, 2, 0, 0)));
        if (row.Reason is { } reason) text.Children.Add(Text(reason, 12.5, Muted, null, new Thickness(0, 4, 0, 0)));
        if (row.Id is { } asked && confirming == asked) text.Children.Add(Text(LinuxStrings.Exclusions_Confirm(row.Summary), 12.5, Red, FontWeight.SemiBold, new Thickness(0, 6, 0, 0)));
        grid.Children.Add(text);
        if (row.Id is { } id && ask is not null && remove is not null)
        {
            var sure = confirming == id;
            var button = Capsule(removing == id ? LinuxStrings.Exclusions_Removing : LinuxStrings.Stops_Remove, sure ? Red : Brushes.Transparent, sure ? Brushes.White : Red, 8, 13, new Thickness(10, 4, 10, 4)); button.IsEnabled = removing is null; button.VerticalAlignment = Avalonia.Layout.VerticalAlignment.Center;
            AutomationProperties.SetName(button, LinuxStrings.Stops_RemoveName(row.Summary));
            button.Click += (_, _) => { if (sure) remove(id); else ask(id); }; Grid.SetColumn(button, 1); grid.Children.Add(button);
        }
        AutomationProperties.SetName(grid, row.Label);
        return grid;
    }
}
