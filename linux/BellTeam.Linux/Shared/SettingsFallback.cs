using System.Net;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

public sealed partial class SettingsWindow
{
    private enum FallbackSaveRecovery { None, Conflict, Unconfirmed }

    private async Task FallbackPageAsync(CancellationToken pageToken)
    {
        var api = workspace.Management.Api;
        var connectionToken = workspace.ConnectionToken;
        var host = NewPage(SettingsPage.Fallback);
        var body = new StackPanel { Spacing = 10 };
        host.Children.Add(body);
        FallbackRecord? current = null;
        var patterns = new List<FallbackPattern>();
        Dictionary<string, HarnessModels> catalog = [];
        var editing = -1;
        var dirty = false;
        var busy = false;
        var recovery = FallbackSaveRecovery.None;
        FallbackRecord? latest = null;
        string? failure = null;
        string? notice = null;
        CancellationTokenSource? retry = null;
        AccountsResponse? accounts = null;
        string? accountFailure = null;
        CancellationTokenSource? accountRetry = null;

        async Task ReadLimitsAsync(int attempt = 0)
        {
            using var request = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            try
            {
                accounts = await new HarnessAccountsApi(api).ReadAsync(request.Token);
                request.Token.ThrowIfCancellationRequested();
                accountFailure = null;
            }
            catch (OperationCanceledException) when (request.IsCancellationRequested) { return; }
            catch (Exception error)
            {
                accounts = null;
                accountFailure = UserError.Text(error);
                if (error is not BellApiException { Status: HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized })
                    _ = RetryLimitsAsync(attempt + 1);
            }
            Render();
        }

        async Task RetryLimitsAsync(int attempt)
        {
            using var delay = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            accountRetry = delay;
            try { await workspace.RetryDelayAsync(attempt, delay.Token); }
            catch (OperationCanceledException) when (delay.IsCancellationRequested) { }
            accountRetry = null;
            if (!pageToken.IsCancellationRequested && !connectionToken.IsCancellationRequested)
                await ReadLimitsAsync(attempt);
        }

        async Task LoadAsync(int attempt = 0)
        {
            if (busy) return;
            using var request = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            busy = true;
            failure = null;
            var retryRead = false;
            Render();
            try
            {
                var next = await RateLimitFallback.ReadAsync(api, request.Token);
                if (recovery == FallbackSaveRecovery.None)
                {
                    catalog = (await api.GetAsync<ModelsResponse>("/api/models", request.Token)).Models;
                    request.Token.ThrowIfCancellationRequested();
                    UseRecord(next);
                }
                else
                {
                    request.Token.ThrowIfCancellationRequested();
                    if (recovery == FallbackSaveRecovery.Unconfirmed && RateLimitFallback.SamePatterns(patterns, next.Patterns))
                        ConfirmSaved(next);
                    else
                        latest = next;
                }
            }
            catch (OperationCanceledException) when (request.IsCancellationRequested) { return; }
            catch (BellApiException error) when (error.Status is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized) { failure = LinuxStrings.Fallback_Owner; }
            catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound || error.Code == "RATE_LIMIT_FALLBACK_UNAVAILABLE")
            {
                failure = LinuxStrings.Fallback_Unavailable;
            }
            catch (Exception)
            {
                failure = recovery == FallbackSaveRecovery.None ? LinuxStrings.Fallback_ReadFailed : LinuxStrings.Fallback_CheckingFailed;
                retryRead = true;
            }
            finally { busy = false; }
            if (retryRead) _ = RetryReadAsync(attempt + 1);
            Render();
        }

        async Task RetryReadAsync(int attempt)
        {
            using var delay = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            retry = delay;
            try { await workspace.RetryDelayAsync(attempt, delay.Token); }
            catch (OperationCanceledException) when (delay.IsCancellationRequested) { }
            retry = null;
            if (!pageToken.IsCancellationRequested && !connectionToken.IsCancellationRequested)
                await LoadAsync(attempt);
        }

        void Reload()
        {
            if (retry is { } pending) pending.Cancel();
            else _ = LoadAsync();
        }

        async Task SaveAsync(FallbackRecord? basis)
        {
            var available = recovery == FallbackSaveRecovery.None ? current : latest;
            if (basis is null || !ReferenceEquals(basis, available) || busy || !dirty || Problem() is not null) return;
            using var request = CancellationTokenSource.CreateLinkedTokenSource(pageToken, connectionToken);
            busy = true;
            failure = null;
            notice = null;
            Render();
            try
            {
                var saved = await RateLimitFallback.SaveAsync(api, basis, [.. patterns], request.Token);
                request.Token.ThrowIfCancellationRequested();
                ConfirmSaved(saved);
            }
            catch (OperationCanceledException) when (request.IsCancellationRequested) { return; }
            catch (BellApiException error) when (error.Status == HttpStatusCode.Conflict)
            {
                recovery = FallbackSaveRecovery.Conflict;
                latest = null;
            }
            catch (Exception error) when (BellApiException.IsResultUnconfirmed(error))
            {
                recovery = FallbackSaveRecovery.Unconfirmed;
                latest = null;
            }
            catch (BellApiException error) when (error.Code == "RATE_LIMIT_FALLBACK_DUPLICATE_HOME") { failure = LinuxStrings.Fallback_Overlap; }
            catch (BellApiException error) when (error.Status == HttpStatusCode.BadRequest) { failure = LinuxStrings.Fallback_Invalid; }
            catch (BellApiException error) when (error.Status is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized) { failure = LinuxStrings.Fallback_Owner; }
            catch (BellApiException) { failure = LinuxStrings.Fallback_SaveFailed; }
            finally { busy = false; }
            if (recovery != FallbackSaveRecovery.None && latest is null)
                await LoadAsync();
            else
                Render();
        }

        void UseRecord(FallbackRecord record)
        {
            current = record;
            patterns = [.. record.Patterns];
            dirty = false;
            recovery = FallbackSaveRecovery.None;
            latest = null;
            failure = null;
            notice = null;
        }

        void ConfirmSaved(FallbackRecord record)
        {
            UseRecord(record);
            notice = LinuxStrings.Fallback_Saved;
        }

        string? Problem()
        {
            if (patterns.Any(pattern => pattern.Steps.Any(step => step.Harness.Length == 0 || step.Model.Length == 0)))
                return LinuxStrings.Fallback_SelectModel;
            return RateLimitFallback.OverlappingHomes(patterns) is { } overlap
                ? LinuxStrings.Fallback_Duplicate(overlap.First, overlap.Second) : null;
        }

        void Change()
        {
            dirty = true;
            failure = null;
            notice = null;
            Render();
        }

        void Render()
        {
            body.Children.Clear();
            if (current is null)
            {
                RenderStatus();
                return;
            }

            var list = new StackPanel { Spacing = 12, IsEnabled = !busy };
            body.Children.Add(list);
            if (recovery != FallbackSaveRecovery.None)
                list.Children.Add(Text(LinuxStrings.Fallback_Draft, 16, Ink, FontWeight.SemiBold));
            if (patterns.Count == 0)
                list.Children.Add(Text(recovery == FallbackSaveRecovery.None ? LinuxStrings.Fallback_Empty : LinuxStrings.Fallback_DraftEmpty, 14, Secondary));
            for (var i = 0; i < patterns.Count; i++) list.Children.Add(PatternCard(i));

            if (recovery != FallbackSaveRecovery.None)
            {
                RenderStatus();
                if (latest is { } serverRecord) RenderLatest(serverRecord);
                return;
            }

            var actions = new WrapPanel { IsEnabled = !busy };
            actions.Children.Add(ActionButton(LinuxStrings.Fallback_AddPattern, () =>
            {
                patterns.Add(new([new("", "")]));
                editing = patterns.Count - 1;
                Change();
            }, patterns.Count < RateLimitFallback.MaxPatterns));
            if (patterns.Count == RateLimitFallback.MaxPatterns) body.Children.Add(Text(LinuxStrings.Fallback_PatternLimit, 13, Secondary));
            var problem = Problem();
            if (problem is not null) body.Children.Add(Banner(problem));
            actions.Children.Add(ActionButton(LinuxStrings.Fallback_Save, () => _ = SaveAsync(current), dirty && problem is null, primary: true));
            body.Children.Add(actions);
            RenderStatus();
        }

        void RenderStatus()
        {
            if (busy)
            {
                var status = recovery != FallbackSaveRecovery.None && latest is null ? LinuxStrings.Fallback_CheckingSave
                    : current is null ? LinuxStrings.Fallback_Loading : LinuxStrings.Fallback_Saving;
                body.Children.Add(Loading(status));
            }
            if (recovery != FallbackSaveRecovery.None)
                body.Children.Add(Banner(recovery == FallbackSaveRecovery.Conflict ? LinuxStrings.Fallback_Conflict : LinuxStrings.Fallback_Unconfirmed));
            if (failure is not null) body.Children.Add(Banner(failure));
            if (retry is not null) body.Children.Add(Text(LinuxStrings.Fallback_Retrying, 13, Secondary));
            if (notice is not null) body.Children.Add(Text(notice, 13, Secondary));
            if (accountFailure is not null)
            {
                body.Children.Add(Banner(LinuxStrings.AccountLimits_LoadFailed(accountFailure)));
                if (accountRetry is not null) body.Children.Add(ActionButton(LinuxStrings.Fallback_Retry, () => accountRetry?.Cancel()));
            }
            if (!busy && (current is null || recovery != FallbackSaveRecovery.None && latest is null))
                body.Children.Add(ActionButton(LinuxStrings.Fallback_Retry, Reload));
        }

        void RenderLatest(FallbackRecord record)
        {
            body.Children.Add(Text(LinuxStrings.Fallback_Latest, 16, Ink, FontWeight.SemiBold));
            if (record.Patterns.Length == 0) body.Children.Add(Text(LinuxStrings.Fallback_Empty, 14, Secondary));
            for (var i = 0; i < record.Patterns.Length; i++)
                body.Children.Add(Card(PatternSummary(i, record.Patterns[i].Steps, showSteps: true)));

            body.Children.Add(new WrapPanel
            {
                IsEnabled = !busy,
                Children =
                {
                    ActionButton(LinuxStrings.Fallback_UseLatest, () =>
                    {
                        UseRecord(record);
                        editing = -1;
                        Render();
                    }),
                    ActionButton(LinuxStrings.Fallback_SaveDraft, () => _ = SaveAsync(record), primary: true)
                }
            });
        }

        StackPanel PatternSummary(int index, FallbackStep[] steps, bool showSteps)
        {
            var content = new StackPanel { Spacing = 8 };
            content.Children.Add(Text(LinuxStrings.Fallback_Pattern(index + 1), 16, Ink, FontWeight.SemiBold));
            if (showSteps)
            {
                var saved = (latest ?? current)?.Patterns.Any(pattern => pattern.Steps.SequenceEqual(steps)) == true;
                var active = saved ? RateLimitFallback.ActiveStep(new(steps), accounts, catalog) : null;
                for (var i = 0; i < steps.Length; i++)
                {
                    var label = StepTitle(i) + "  " + Describe(steps[i], i);
                    if (i != active) { content.Children.Add(Text(label, 13, Secondary)); continue; }
                    var activeLabel = Text(label, 13, Ink, FontWeight.SemiBold);
                    AutomationProperties.SetAutomationId(activeLabel, $"fallback-active-step-{index}-{i}");
                    var row = new Border
                    {
                        Background = new SolidColorBrush(Color.FromArgb(20, 97, 71, 212)),
                        BorderBrush = Violet, BorderThickness = new Thickness(3, 0, 0, 0),
                        CornerRadius = new CornerRadius(5), Padding = new Thickness(8, 5),
                        Child = activeLabel
                    };
                    content.Children.Add(row);
                }
            }
            return content;
        }

        Control PatternCard(int index)
        {
            var steps = patterns[index].Steps;
            var editable = recovery == FallbackSaveRecovery.None;
            var content = PatternSummary(index, steps, showSteps: !editable || editing != index);
            if (!editable) return Card(content);
            var actions = new WrapPanel();
            actions.Children.Add(ActionButton(editing == index ? LinuxStrings.Fallback_DoneEditing : LinuxStrings.Fallback_Edit,
                () => { editing = editing == index ? -1 : index; Render(); }));
            actions.Children.Add(ActionButton(LinuxStrings.Fallback_Up, () => MovePattern(index, -1), index > 0));
            actions.Children.Add(ActionButton(LinuxStrings.Fallback_Down, () => MovePattern(index, 1), index + 1 < patterns.Count));
            actions.Children.Add(ActionButton(LinuxStrings.Fallback_Delete, () => { patterns.RemoveAt(index); editing = -1; Change(); }));
            content.Children.Add(actions);
            if (editing == index)
            {
                for (var i = 0; i < steps.Length; i++) content.Children.Add(StepEditor(index, i));
                content.Children.Add(ActionButton(LinuxStrings.Fallback_AddStep, () => SetSteps(index, [.. steps, new("", "")]),
                    steps.Length < RateLimitFallback.MaxSteps));
                if (steps.Length == RateLimitFallback.MaxSteps) content.Children.Add(Text(LinuxStrings.Fallback_StepLimit, 13, Secondary));
            }
            return Card(content);
        }

        Control StepEditor(int pattern, int index)
        {
            var steps = patterns[pattern].Steps;
            var step = steps[index];
            void Update(FallbackStep value)
            {
                var changed = (FallbackStep[])steps.Clone();
                changed[index] = value;
                SetSteps(pattern, changed);
            }
            void Move(int offset)
            {
                var changed = (FallbackStep[])steps.Clone();
                (changed[index], changed[index + offset]) = (changed[index + offset], changed[index]);
                SetSteps(pattern, changed);
            }

            var cli = FallbackPicker(LinuxStrings.Fallback_Harness, workspace.Harnesses.Choices(index == 0 ? HarnessList.FallbackHome : HarnessList.FallbackTarget,
                    RateLimitFallback.Choices(index, catalog.ContainsKey(SeatControlApi.GeminiWebId), step.Harness), step.Harness).Select(item => new FormOption(item.Id, item.Label)),
                step.Harness, LinuxStrings.Fallback_Choose, value => Update(new(value, "")));
            var model = FallbackPicker(LinuxStrings.Fallback_Model, BackgroundAgentChoices.Models(catalog, step.Harness).Select(item => new FormOption(item.Id, item.Label)),
                step.Model, LinuxStrings.Fallback_Choose, value => Update(new(step.Harness, value)));
            var efforts = BackgroundAgentChoices.Efforts(catalog, step.Harness, step.Model);
            var effort = FallbackPicker(LinuxStrings.Fallback_Effort, efforts.Select(value => new FormOption(value, EffortText.Label(value))),
                step.ReasoningEffort ?? "", index == 0 ? LinuxStrings.Fallback_AnyEffort : LinuxStrings.Fallback_DefaultEffort,
                value => Update(step with { ReasoningEffort = value.Length == 0 ? null : value }));
            var actions = new WrapPanel();
            // A move must not put gemini-web (home only) into a fallback target.
            var webHome = steps[0].Harness == SeatControlApi.GeminiWebId;
            actions.Children.Add(ActionButton(LinuxStrings.Fallback_Up, () => Move(-1), index > 0 && !(webHome && index == 1)));
            actions.Children.Add(ActionButton(LinuxStrings.Fallback_Down, () => Move(1), index + 1 < steps.Length && !(webHome && index == 0)));
            actions.Children.Add(ActionButton(LinuxStrings.Fallback_Delete, () => SetSteps(pattern, steps.Where((_, position) => position != index).ToArray()), steps.Length > 1));
            return FormSection(StepTitle(index), new GroupCard(cli, model, effort, Row(actions)));
        }

        string Describe(FallbackStep step, int index)
        {
            if (step.Harness.Length == 0 || step.Model.Length == 0) return LinuxStrings.Fallback_Choose;
            var name = workspace.Harnesses.Rows is null ? RateLimitFallback.Label(step.Harness) : workspace.Harnesses.Label(step.Harness);
            var model = BackgroundAgentChoices.Models(catalog, step.Harness).FirstOrDefault(item => item.Id == step.Model)?.Label ?? step.Model;
            var effort = step.ReasoningEffort is { } selected ? EffortText.Label(selected)
                : index == 0 ? LinuxStrings.Fallback_AnyEffort : LinuxStrings.Fallback_DefaultEffort;
            return string.Join(" · ", name, model, effort);
        }

        void MovePattern(int index, int offset)
        {
            var next = index + offset;
            (patterns[index], patterns[next]) = (patterns[next], patterns[index]);
            if (editing == index) editing = next;
            else if (editing == next) editing = index;
            Change();
        }

        void SetSteps(int index, FallbackStep[] steps)
        {
            patterns[index] = new(steps);
            Change();
        }

        await Task.WhenAll(LoadAsync(), ReadLimitsAsync());
    }

    private static string StepTitle(int index) => index == 0 ? LinuxStrings.Fallback_Home : LinuxStrings.Fallback_Target(index);

    private static Control FallbackPicker(string label, IEnumerable<FormOption> choices, string value, string empty, Action<string> changed)
    {
        var options = new List<FormOption> { new("", empty) };
        options.AddRange(choices);
        if (options.All(option => option.Id != value)) options.Add(new(value, LinuxStrings.Fallback_SavedValue(value)));
        var picker = EditorFormView.Popup(label, options.ToArray(), value);
        picker.HorizontalAlignment = HorizontalAlignment.Stretch;
        picker.SelectionChanged += (_, _) => { if (picker.SelectedId() is { } selected && selected != value) changed(selected); };
        return Row(new StackPanel { Spacing = 4, Children = { Text(label, 13, Secondary), picker } });
    }

    private static Button ActionButton(string label, Action click, bool enabled = true, bool primary = false)
    {
        var button = Capsule(label, primary ? Violet : Fill, primary ? Brushes.White : Ink, 8, 13, new Thickness(12, 8));
        button.Margin = new Thickness(0, 0, 6, 6);
        button.HorizontalAlignment = HorizontalAlignment.Left;
        button.IsEnabled = enabled;
        button.Click += (_, _) => click();
        return button;
    }
}
