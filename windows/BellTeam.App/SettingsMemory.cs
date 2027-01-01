using System.Globalization;
using System.Net;
using System.Windows;
using System.Windows.Controls;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

// 設定「メモリ制御」 (docs/windows-architecture.md): the live-seat memory budget and the container's own memory limit, Owner only.
// Reads retry with a capped back-off until they answer; the budget PATCH and the apply POST are never resent. A lost answer to the apply is settled by reading the change by its requestId.
public sealed partial class SettingsWindow
{
    private static readonly TimeSpan MemoryPoll = TimeSpan.FromSeconds(2);

    private async Task MemoryPageAsync(CancellationToken pageToken)
    {
        var planning = workspace.Planning;
        var page = NewPage(SettingsPage.Memory); var body = new StackPanel(); page.Children.Add(body);
        MemoryBudgetRecord? record = null; ContainerMemoryInfo? container = null; ContainerMemoryOperation? operation = null;
        string limitText = "", softText = "", holdText = "", idleText = "", containerText = "";
        string? readFailure = null, budgetNote = null, budgetFailure = null, containerFailure = null;
        // one-send.machine.json and stale-read.machine.json
        var loading = new OneSend(); var saving = new OneSend(); var watching = new OneSend(); var offline = new StaleRead();
        CancellationTokenSource? retry = null;
        TextBox? limitBox = null, softBox = null, holdBox = null, idleBox = null, containerBox = null;

        // The text boxes are the truth while they exist: what was typed is read at the moment of the action, not from change events.
        void Sync() { limitText = limitBox?.Text ?? limitText; softText = softBox?.Text ?? softText; holdText = holdBox?.Text ?? holdText; idleText = idleBox?.Text ?? idleText; containerText = containerBox?.Text ?? containerText; }

        void UseRecord(MemoryBudgetRecord value)
        {
            record = value;
            limitBox = softBox = holdBox = idleBox = null;
            limitText = value.Settings.LimitGb?.ToString(CultureInfo.InvariantCulture) ?? ""; softText = value.Settings.SoftPercent.ToString(CultureInfo.InvariantCulture);
            holdText = value.Settings.HoldPercent.ToString(CultureInfo.InvariantCulture); idleText = value.Settings.IdleMinutes.ToString(CultureInfo.InvariantCulture);
        }

        static string Failure(BellApiException error, string fallback) => error.Status is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized ? AppStrings.SettingsMemory_Owner
            : error.Status is HttpStatusCode.NotFound or HttpStatusCode.ServiceUnavailable ? AppStrings.SettingsMemory_Unavailable : fallback;
        static bool Known(BellApiException error) => error.Status is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized or HttpStatusCode.NotFound or HttpStatusCode.ServiceUnavailable;

        async Task LoadAsync(int attempt = 0)
        {
            if (loading.Sending) return;
            loading.Sending = true; readFailure = null; Render();
            var again = false;
            try
            {
                try { var next = await planning.MemoryBudgetAsync(pageToken); if (record is null) UseRecord(next); }
                catch (BellApiException error) when (Known(error)) { readFailure = Failure(error, ""); }
                try { container = await planning.ContainerMemoryAsync(pageToken); operation = container.Operation ?? operation; }
                catch (BellApiException error) when (Known(error)) { readFailure ??= Failure(error, ""); }
            }
            catch (OperationCanceledException) when (pageToken.IsCancellationRequested) { return; }
            catch (Exception) { readFailure = AppStrings.SettingsMemory_ReadFailed; again = true; }
            finally { loading.Sending = false; }
            if (again) _ = RetryReadAsync(attempt + 1);
            Render();
            if (container is { Operation: { Finished: false } running } && !watching.Sending) _ = WatchAsync(running.RequestId);
        }

        async Task RetryReadAsync(int attempt)
        {
            using var delay = CancellationTokenSource.CreateLinkedTokenSource(pageToken);
            retry = delay;
            try { await Task.Delay(LatticeChart.BackoffMs(attempt), delay.Token); }
            catch (OperationCanceledException) when (delay.IsCancellationRequested) { }
            retry = null;
            if (!pageToken.IsCancellationRequested) await LoadAsync(attempt);
        }

        void Reload() { if (retry is { } pending) pending.Cancel(); else _ = LoadAsync(); }

        // Reads the container change until the updater says it ended. The restart drops the connection; that is waited out, not an error.
        async Task WatchAsync(string requestId)
        {
            if (watching.Sending) return;
            watching.Sending = true; offline.Stale = false;
            var attempt = 0;
            try
            {
                while (true)
                {
                    try
                    {
                        operation = await planning.ContainerMemoryOperationAsync(requestId, pageToken);
                        attempt = 0; offline.Stale = false; Render();
                        if (operation.Finished) break;
                        await Task.Delay(MemoryPoll, pageToken);
                    }
                    catch (OperationCanceledException) when (pageToken.IsCancellationRequested) { return; }
                    catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound) { operation = null; containerFailure = AppStrings.SettingsMemory_NotStarted; break; }
                    catch (BellApiException error) when (error.Status is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized) { containerFailure = AppStrings.SettingsMemory_Owner; break; }
                    catch (Exception) { offline.Stale = true; Render(); await Task.Delay(LatticeChart.BackoffMs(++attempt), pageToken); }
                }
            }
            finally { watching.Sending = false; offline.Stale = false; }
            Render();
            await LoadAsync();
        }

        static (bool Ok, double? Value) ParseLimit(string text)
        {
            text = text.Trim();
            if (text.Length == 0) return (true, null);
            return double.TryParse(text, NumberStyles.Float, CultureInfo.InvariantCulture, out var value) && double.IsFinite(value) ? (true, value) : (false, null);
        }

        MemoryBudgetValues? Draft(out string? problem)
        {
            Sync();
            var limit = ParseLimit(limitText);
            if (!limit.Ok || !int.TryParse(softText.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var soft) || !int.TryParse(holdText.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var hold)
                || !int.TryParse(idleText.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var idle)) { problem = AppStrings.SettingsMemory_NumberInvalid; return null; }
            var draft = new MemoryBudgetValues(limit.Value, soft, hold, idle);
            problem = draft.Problem();
            return problem is null ? draft : null;
        }

        async Task SaveAsync()
        {
            if (record is not { } basis || saving.Sending) return;
            budgetNote = null; budgetFailure = null;
            if (Draft(out var problem) is not { } draft) { budgetFailure = problem; Render(); return; }
            saving.Sending = true; Render();
            var reread = false;
            try { UseRecord(await planning.SaveMemoryBudgetAsync(basis, draft, pageToken)); budgetNote = AppStrings.SettingsMemory_Saved; }
            catch (OperationCanceledException) when (pageToken.IsCancellationRequested) { return; }
            catch (BellApiException error) when (error.Status == HttpStatusCode.Conflict) { budgetFailure = AppStrings.SettingsMemory_Conflict; reread = true; }
            catch (Exception error) when (BellApiException.IsResultUnconfirmed(error)) { budgetFailure = AppStrings.SettingsMemory_SaveUnconfirmed; reread = true; }
            catch (BellApiException error) { budgetFailure = Failure(error, UserError.Text(error).Length != 0 ? UserError.Text(error) : AppStrings.SettingsMemory_SaveFailed); }
            finally { saving.Sending = false; }
            if (reread) { record = null; await LoadAsync(); } else Render();
        }

        async Task ApplyAsync()
        {
            containerFailure = null; Sync();
            var limit = ParseLimit(containerText);
            var problem = !limit.Ok ? AppStrings.SettingsMemory_NumberInvalid : container?.Problem(limit.Value);
            if (problem is not null) { containerFailure = problem; Render(); return; }
            var ask = new ConfirmationWindow(AppStrings.SettingsMemory_Apply, AppStrings.SettingsMemory_Confirm, AppStrings.SettingsMemory_ConfirmYes, AppStrings.SettingsMemory_ConfirmNo) { Owner = DialogOwner };
            if (ask.ShowDialog() != true) return;
            var requestId = Guid.NewGuid().ToString();
            Render();
            try { operation = await planning.ApplyContainerMemoryAsync(limit.Value, requestId, pageToken); }
            catch (OperationCanceledException) when (pageToken.IsCancellationRequested) { return; }
            catch (Exception error) when (BellApiException.IsResultUnconfirmed(error)) { operation = null; }
            catch (BellApiException error) { containerFailure = Failure(error, UserError.Text(error).Length != 0 ? UserError.Text(error) : AppStrings.SettingsMemory_ApplyFailed); Render(); return; }
            await WatchAsync(requestId);
        }

        static string Gb(long? bytes) => bytes is { } value ? AppStrings.SettingsMemory_Gb((value / 1073741824.0).ToString("0.##", CultureInfo.CurrentCulture)) : AppStrings.SettingsMemory_NoLimit;

        UIElement Number(string hint, string value, Action<TextBox> bind, bool enabled)
        {
            var (element, box) = Field(hint, value);
            box.IsEnabled = enabled; bind(box);
            return Row(element);
        }
        static Button Action(string label, Action click, bool enabled = true, bool primary = false)
        {
            var button = primary ? MainButton(label) : Capsule(label, System.Windows.Media.Brushes.Transparent, Violet, 10, 14, new Thickness(0, 9, 18, 9));
            button.HorizontalAlignment = HorizontalAlignment.Left; button.IsEnabled = enabled; button.Click += (_, _) => click(); return button;
        }

        void Render()
        {
            Sync(); body.Children.Clear();
            if (loading.Sending && record is null && container is null) body.Children.Add(Loading(AppStrings.SettingsMemory_Loading));
            if (readFailure is not null) body.Children.Add(Banner(readFailure));
            if (retry is not null) body.Children.Add(Text(AppStrings.SettingsMemory_Retrying, 13, Secondary, null, new Thickness(0, 6, 0, 0)));
            if (record is not null)
            {
                var group = new GroupCard(
                    Number(AppStrings.SettingsMemory_Limit_Hint, limitText, box => limitBox = box, !saving.Sending), Number(AppStrings.SettingsMemory_Soft_Hint, softText, box => softBox = box, !saving.Sending),
                    Number(AppStrings.SettingsMemory_Hold_Hint, holdText, box => holdBox = box, !saving.Sending), Number(AppStrings.SettingsMemory_Idle_Hint, idleText, box => idleBox = box, !saving.Sending));
                body.Children.Add(FormSection(AppStrings.SettingsMemory_Budget_Heading, group, AppStrings.SettingsMemory_Budget_Footer));
                if (budgetFailure is not null) body.Children.Add(Banner(budgetFailure));
                if (saving.Sending) body.Children.Add(Loading(AppStrings.SettingsMemory_Saving));
                else if (budgetNote is not null) body.Children.Add(Text(budgetNote, 13, Secondary, null, new Thickness(0, 6, 0, 0)));
                body.Children.Add(Action(AppStrings.SettingsMemory_Save, () => _ = SaveAsync(), !saving.Sending, primary: true));
            }
            if (container is { } info)
            {
                var group = new GroupCard(Row(LabeledRow(AppStrings.SettingsMemory_Container_Current, Gb(info.ContainerLimitBytes))));
                if (info.HostTotalBytes is not null) group.Add(Row(LabeledRow(AppStrings.SettingsMemory_Container_Host, Gb(info.HostTotalBytes))));
                var running = watching.Sending || info.Busy;
                if (info.Supported) group.Add(Number(AppStrings.SettingsMemory_Container_Hint, containerText, box => containerBox = box, !running));
                body.Children.Add(FormSection(AppStrings.SettingsMemory_Container_Heading, group, AppStrings.SettingsMemory_Container_Footer));
                if (!info.Supported) body.Children.Add(Banner(AppStrings.SettingsMemory_Container_Unsupported));
                if (operation is { } shown)
                {
                    body.Children.Add(Text(shown.PhaseText, 14, shown.Phase == "failed" ? Red : Ink, null, new Thickness(0, 6, 0, 0)));
                    if (shown.Phase == "failed" && shown.Error is { Length: > 0 } code) body.Children.Add(Text(AppStrings.SettingsMemory_Cause(code), 13, Secondary, null, new Thickness(0, 2, 0, 0)));
                    if (shown.RollbackText is { } rollback) body.Children.Add(Text(rollback, 13, Secondary, null, new Thickness(0, 2, 0, 0)));
                }
                if (offline.Stale) body.Children.Add(Text(AppStrings.SettingsMemory_Waiting, 13, Secondary, null, new Thickness(0, 6, 0, 0)));
                if (containerFailure is not null) body.Children.Add(Banner(containerFailure));
                if (info.Supported) body.Children.Add(Action(AppStrings.SettingsMemory_Apply, () => _ = ApplyAsync(), !running));
            }
            if (!loading.Sending && retry is null && (record is null || container is null)) body.Children.Add(Action(AppStrings.SettingsMemory_Reload, Reload));
        }

        await LoadAsync();
    }
}
