using System.Globalization;
using System.Net;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

// メモリ制御 (docs/linux-architecture.md): the live-seat memory budget and the container's own memory limit, Owner only.
// Reads retry with a capped back-off until they answer; the budget PATCH and the apply POST are never resent. A lost answer to the apply is settled by reading the change by its requestId.
public sealed partial class SettingsWindow
{
    private static readonly TimeSpan MemoryPoll = TimeSpan.FromSeconds(2);

    private async Task MemoryPageAsync(CancellationToken pageToken)
    {
        var planning = workspace.Planning;
        var connectionToken = workspace.ConnectionToken;
        var host = NewPage(SettingsPage.Memory);
        var body = new StackPanel { Spacing = 12 };
        host.Children.Add(body);
        MemoryBudgetRecord? record = null;
        ContainerMemoryInfo? container = null;
        ContainerMemoryOperation? operation = null;
        string limitText = "", softText = "", holdText = "", idleText = "", containerText = "";
        string? readFailure = null, budgetNote = null, budgetFailure = null, containerFailure = null;
        bool loading = false, saving = false, confirming = false, watching = false, offline = false;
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

        string? Failure(BellApiException error, string fallback) => error.Status is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized ? LinuxStrings.Memory_Owner
            : error.Status is HttpStatusCode.NotFound or HttpStatusCode.ServiceUnavailable ? LinuxStrings.Memory_Unavailable : fallback;

        async Task LoadAsync(int attempt = 0)
        {
            if (loading) return;
            loading = true; readFailure = null; Render();
            using var request = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            var again = false;
            try
            {
                try { var next = await planning.MemoryBudgetAsync(request.Token); if (record is null) UseRecord(next); }
                catch (BellApiException error) when (Failure(error, "") is { Length: > 0 } known) { readFailure = known; }
                try
                {
                    container = await planning.ContainerMemoryAsync(request.Token);
                    operation = container.Operation ?? operation;
                }
                catch (BellApiException error) when (Failure(error, "") is { Length: > 0 } known) { readFailure ??= known; }
            }
            catch (OperationCanceledException) when (request.IsCancellationRequested) { return; }
            catch (Exception) { readFailure = LinuxStrings.Memory_ReadFailed; again = true; }
            finally { loading = false; }
            if (again) _ = RetryReadAsync(attempt + 1);
            Render();
            if (container is { Operation: { Finished: false } running } && !watching) _ = WatchAsync(running.RequestId);
        }

        async Task RetryReadAsync(int attempt)
        {
            using var delay = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            retry = delay;
            try { await workspace.RetryDelayAsync(attempt, delay.Token); }
            catch (OperationCanceledException) when (delay.IsCancellationRequested) { }
            retry = null;
            if (!pageToken.IsCancellationRequested && !connectionToken.IsCancellationRequested) await LoadAsync(attempt);
        }

        void Reload() { if (retry is { } pending) pending.Cancel(); else _ = LoadAsync(); }

        // Reads the container change until the updater says it ended. The restart drops the connection; that is waited out, not an error.
        async Task WatchAsync(string requestId)
        {
            if (watching) return;
            watching = true; offline = false;
            using var request = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            var attempt = 0;
            try
            {
                while (true)
                {
                    try
                    {
                        operation = await planning.ContainerMemoryOperationAsync(requestId, request.Token);
                        attempt = 0; offline = false; Render();
                        if (operation.Finished) break;
                        await Task.Delay(MemoryPoll, request.Token);
                    }
                    catch (OperationCanceledException) when (request.IsCancellationRequested) { return; }
                    catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound) { operation = null; containerFailure = LinuxStrings.Memory_NotStarted; break; }
                    catch (BellApiException error) when (error.Status is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized) { containerFailure = LinuxStrings.Memory_Owner; break; }
                    catch (Exception) { offline = true; Render(); await workspace.RetryDelayAsync(++attempt, request.Token); }
                }
            }
            finally { watching = false; offline = false; }
            Render();
            await LoadAsync();
        }

        (bool Ok, double? Value) ParseLimit(string text)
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
                || !int.TryParse(idleText.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out var idle)) { problem = LinuxStrings.Memory_NumberInvalid; return null; }
            var draft = new MemoryBudgetValues(limit.Value, soft, hold, idle);
            problem = draft.Problem();
            return problem is null ? draft : null;
        }

        async Task SaveAsync()
        {
            if (record is not { } basis || saving) return;
            budgetNote = null; budgetFailure = null;
            if (Draft(out var problem) is not { } draft) { budgetFailure = problem; Render(); return; }
            using var request = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            saving = true; Render();
            var reread = false;
            try { UseRecord(await planning.SaveMemoryBudgetAsync(basis, draft, request.Token)); budgetNote = LinuxStrings.Memory_Saved; }
            catch (OperationCanceledException) when (request.IsCancellationRequested) { return; }
            catch (BellApiException error) when (error.Status == HttpStatusCode.Conflict) { budgetFailure = LinuxStrings.Memory_Conflict; reread = true; }
            catch (Exception error) when (BellApiException.IsResultUnconfirmed(error)) { budgetFailure = LinuxStrings.Memory_SaveUnconfirmed; reread = true; }
            catch (BellApiException error) { budgetFailure = Failure(error, error.Message.Length != 0 ? error.Message : LinuxStrings.Memory_SaveFailed); }
            finally { saving = false; }
            if (reread) { record = null; await LoadAsync(); } else Render();
        }

        void AskApply()
        {
            containerFailure = null; Sync();
            var limit = ParseLimit(containerText);
            var problem = !limit.Ok ? LinuxStrings.Memory_NumberInvalid : container?.Problem(limit.Value);
            if (problem is not null) { containerFailure = problem; Render(); return; }
            confirming = true; Render();
        }

        async Task ApplyAsync()
        {
            confirming = false; containerFailure = null;
            var limit = ParseLimit(containerText).Value;
            var requestId = Guid.NewGuid().ToString();
            using var request = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            Render();
            try { operation = await planning.ApplyContainerMemoryAsync(limit, requestId, request.Token); }
            catch (OperationCanceledException) when (request.IsCancellationRequested) { return; }
            catch (Exception error) when (BellApiException.IsResultUnconfirmed(error)) { operation = null; }
            catch (BellApiException error) { containerFailure = Failure(error, error.Message.Length != 0 ? error.Message : LinuxStrings.Memory_ApplyFailed); Render(); return; }
            await WatchAsync(requestId);
        }

        static string Gb(long? bytes) => bytes is { } value ? LinuxStrings.Memory_Gb((value / 1073741824.0).ToString("0.##", CultureInfo.CurrentCulture)) : LinuxStrings.Memory_NoLimit;

        Control Number(string hint, string value, Action<TextBox> bind, bool enabled)
        {
            var (element, box) = Field(hint, value);
            box.IsEnabled = enabled; bind(box);
            return Row(element);
        }

        void Render()
        {
            Sync(); body.Children.Clear();
            if (loading && record is null && container is null) body.Children.Add(Loading(LinuxStrings.Memory_Loading));
            if (readFailure is not null) body.Children.Add(Banner(readFailure));
            if (retry is not null) body.Children.Add(Text(LinuxStrings.Memory_Retrying, 13, Secondary));
            if (record is not null)
            {
                var group = new GroupCard(
                    Number(LinuxStrings.Memory_Limit_Hint, limitText, box => limitBox = box, !saving), Number(LinuxStrings.Memory_Soft_Hint, softText, box => softBox = box, !saving),
                    Number(LinuxStrings.Memory_Hold_Hint, holdText, box => holdBox = box, !saving), Number(LinuxStrings.Memory_Idle_Hint, idleText, box => idleBox = box, !saving));
                body.Children.Add(FormSection(LinuxStrings.Memory_Budget_Heading, group, LinuxStrings.Memory_Budget_Footer));
                if (budgetFailure is not null) body.Children.Add(Banner(budgetFailure));
                if (saving) body.Children.Add(Loading(LinuxStrings.Memory_Saving));
                else if (budgetNote is not null) body.Children.Add(Text(budgetNote, 13, Secondary));
                body.Children.Add(ActionButton(LinuxStrings.Memory_Save, () => _ = SaveAsync(), !saving, primary: true));
            }
            if (container is { } info)
            {
                var group = new GroupCard(Row(LabeledRow(LinuxStrings.Memory_Container_Current, Gb(info.ContainerLimitBytes))));
                if (info.HostTotalBytes is not null) group.Add(Row(LabeledRow(LinuxStrings.Memory_Container_Host, Gb(info.HostTotalBytes))));
                var running = watching || info.Busy;
                if (info.Supported) group.Add(Number(LinuxStrings.Memory_Container_Hint, containerText, box => containerBox = box, !running && !confirming));
                body.Children.Add(FormSection(LinuxStrings.Memory_Container_Heading, group, LinuxStrings.Memory_Container_Footer));
                if (!info.Supported) body.Children.Add(Banner(LinuxStrings.Memory_Container_Unsupported));
                if (operation is { } shown)
                {
                    body.Children.Add(Text(shown.PhaseText, 14, shown.Phase == "failed" ? Red : Ink));
                    if (shown.Phase == "failed" && shown.Error is { Length: > 0 } code) body.Children.Add(Text(LinuxStrings.Memory_Cause(code), 13, Secondary));
                    if (shown.RollbackText is { } rollback) body.Children.Add(Text(rollback, 13, Secondary));
                }
                if (offline) body.Children.Add(Text(LinuxStrings.Memory_Waiting, 13, Secondary));
                if (containerFailure is not null) body.Children.Add(Banner(containerFailure));
                if (confirming)
                {
                    body.Children.Add(Banner(LinuxStrings.Memory_Confirm));
                    var actions = new WrapPanel();
                    actions.Children.Add(ActionButton(LinuxStrings.Memory_ConfirmYes, () => _ = ApplyAsync(), primary: true));
                    actions.Children.Add(ActionButton(LinuxStrings.Memory_ConfirmNo, () => { confirming = false; Render(); }));
                    body.Children.Add(actions);
                }
                else if (info.Supported) body.Children.Add(ActionButton(LinuxStrings.Memory_Apply, AskApply, !running));
            }
            if (!loading && retry is null && (record is null || container is null)) body.Children.Add(ActionButton(LinuxStrings.Memory_Reload, Reload));
        }

        await LoadAsync();
    }
}
