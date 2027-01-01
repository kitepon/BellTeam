using System.Net;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

public sealed partial class SettingsWindow
{
    private static string FallbackTitle => AppStrings.SettingsFallback_FallbackTitle_1;

    internal async Task OpenFallbackAsync()
    {
        if (lifetime is null || inSubPage || selected != SettingsPage.Ai) return;
        var page = NewPage(null, scroll: false);
        var editor = new FallbackEditor(workspace, lifetime.Token, saving => Busy = saving);
        page.Children.Add(editor);
        ShowSubPage(FallbackTitle, new ScrollViewer { Content = page, VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled }, Reopen);
        await editor.LoadAsync();
    }
}

internal sealed class FallbackEditor(Workspace workspace, CancellationToken token, Action<bool> setBusy) : StackPanel
{
    private FallbackRecord? saved, latest;
    private readonly List<FallbackPattern> patterns = [];
    private Dictionary<string, HarnessModels> catalog = [];
    private AccountsResponse? accounts;
    private List<FallbackStep>? steps;
    private int? editIndex;
    private bool finished;
    // stale-read.machine.json
    private readonly StaleRead reviewingRead = new();
    private bool reviewing { get => reviewingRead.Stale; set => reviewingRead.Stale = value; }
    // one-send.machine.json
    private readonly OneSend catalogReadingFlight = new();
    private bool catalogReading { get => catalogReadingFlight.Sending; set => catalogReadingFlight.Sending = value; }
    // one-send.machine.json
    private readonly OneSend readingFlight = new();
    private bool reading { get => readingFlight.Sending; set => readingFlight.Sending = value; }
    // one-send.machine.json
    private readonly OneSend savingFlight = new();
    private bool saving { get => savingFlight.Sending; set => savingFlight.Sending = value; }
    private string? readError, writeMessage, catalogError, accountsError;
    // stale-read.machine.json
    private readonly StaleRead retryingRead = new();
    private bool retrying { get => retryingRead.Stale; set => retryingRead.Stale = value; }
    private int failures;
    private ReadRetry? retry;
    private ReadRetry Retry => retry ??= new(workspace.RetryDelayAsync, token);

    public Task LoadAsync() => Task.WhenAll(ReadAsync(), ReadCatalogAsync(), ReadAccountsAsync());

    private async Task ReadAccountsAsync()
    {
        try { accounts = await new HarnessAccountsApi(workspace.Management.Api).ReadAsync(token); accountsError = null; }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { accountsError = UserError.Text(error); }
        if (!token.IsCancellationRequested) Render();
    }

    private async Task ReadAsync()
    {
        if (reading || token.IsCancellationRequested) return;
        Retry.Cancel();
        retrying = false;
        reading = true;
        readError = null;
        Render();
        try
        {
            var record = await RateLimitFallback.ReadAsync(workspace.Management.Api, token);
            token.ThrowIfCancellationRequested();
            failures = 0;
            if (reviewing && !RateLimitFallback.SamePatterns(patterns, record.Patterns)) latest = record;
            else
            {
                var confirmed = reviewing;
                Use(record);
                finished = confirmed;
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (BellApiException error) when (error.Status is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
        {
            readError = AppStrings.SettingsFallback_ReadAsync_1;
        }
        catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound || error.Code == "RATE_LIMIT_FALLBACK_UNAVAILABLE")
        {
            readError = AppStrings.SettingsFallback_ReadAsync_2;
        }
        catch (Exception error)
        {
            readError = AppStrings.SettingsFallback_ReadAsync_3(UserError.Text(error));
            retrying = true;
        }
        finally { reading = false; }
        if (token.IsCancellationRequested) return;
        Render();
        if (retrying) Retry.Schedule(failures++, ReadAsync);
    }

    private async Task ReadCatalogAsync()
    {
        if (catalogReading || token.IsCancellationRequested) return;
        catalogReading = true;
        catalogError = null;
        try
        {
            var response = await workspace.Management.Api.GetAsync<ModelsResponse>("/api/models", token);
            token.ThrowIfCancellationRequested();
            catalog = response.Models;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
        catch (Exception error) { catalogError = UserError.Text(error); }
        finally { catalogReading = false; }
        if (!token.IsCancellationRequested) Render();
    }

    private async Task SaveAsync(FallbackRecord basis)
    {
        if (saving || token.IsCancellationRequested || PatternProblem() is not null) return;
        saving = true;
        setBusy(true);
        finished = false;
        writeMessage = null;
        Render();
        var check = false;
        try
        {
            var record = await RateLimitFallback.SaveAsync(workspace.Management.Api, basis, [.. patterns], token);
            token.ThrowIfCancellationRequested();
            Use(record);
            finished = true;
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (BellApiException error) when (error.Status == HttpStatusCode.Conflict)
        {
            check = true;
            writeMessage = AppStrings.SettingsFallback_SaveAsync_1;
        }
        catch (BellApiException error) when (error.Code == "RATE_LIMIT_FALLBACK_DUPLICATE_HOME")
        {
            writeMessage = AppStrings.SettingsFallback_SaveAsync_2;
        }
        catch (BellApiException error) when (error.Status == HttpStatusCode.BadRequest)
        {
            writeMessage = AppStrings.SettingsFallback_SaveAsync_3;
        }
        catch (BellApiException error) when (error.Code == "RATE_LIMIT_FALLBACK_UNAVAILABLE")
        {
            writeMessage = AppStrings.SettingsFallback_ReadAsync_2;
        }
        catch (Exception error)
        {
            check = BellApiException.IsResultUnconfirmed(error);
            writeMessage = EditorText.Failure(error);
        }
        finally
        {
            saving = false;
            setBusy(false);
        }
        if (token.IsCancellationRequested) return;
        if (check)
        {
            reviewing = true;
            latest = null;
            await ReadAsync();
        }
        else Render();
    }

    private void Use(FallbackRecord record)
    {
        saved = record;
        patterns.Clear();
        patterns.AddRange(record.Patterns);
        reviewing = false;
        latest = null;
        writeMessage = null;
    }

    private void Render()
    {
        Children.Clear();
        Children.Add(Text(AppStrings.SettingsFallback_FallbackTitle_1, 24, Ink, FontWeights.SemiBold));
        Children.Add(Text(AppStrings.SettingsFallback_Render_2, 14, Secondary, null, new Thickness(0, 8, 0, 12)));
        if (readError is not null) Children.Add(Banner(readError));
        if (accountsError is not null)
        {
            Children.Add(Banner(accountsError));
            Children.Add(Command(AppStrings.ApprovalsWindow_Toolbar_15, () => _ = ReadAccountsAsync()));
        }
        if (writeMessage is not null) Children.Add(Banner(writeMessage));
        if (reading) Children.Add(Text(AppStrings.SettingsFallback_Render_3, 13, Secondary));
        if (saving) Children.Add(Text(AppStrings.SettingsPages_ProfilePageAsync_13, 13, Secondary));
        if (!reading && (readError is not null || reviewing && latest is null))
            Children.Add(Command(AppStrings.ApprovalsWindow_Toolbar_15, () => _ = ReadAsync()));
        if (saved is null) return;
        if (reviewing) { RenderReview(); return; }
        if (steps is not null) { RenderEdit(); return; }

        Children.Add(Text(AppStrings.SettingsFallback_Render_6(patterns.Count, RateLimitFallback.MaxPatterns), 16, Ink, FontWeights.SemiBold));
        Children.Add(PatternList(patterns, !saving));
        var commands = Commands();
        commands.Children.Add(Command(AppStrings.SettingsFallback_Render_7, () => StartEdit(null), !saving && patterns.Count < RateLimitFallback.MaxPatterns));
        var problem = PatternProblem();
        commands.Children.Add(Command(AppStrings.EditorForm_SaveLabel_1, () => _ = SaveAsync(saved),
            !saving && problem is null && !RateLimitFallback.SamePatterns(patterns, saved.Patterns), primary: true));
        Children.Add(commands);
        if (problem is not null) Children.Add(Banner(problem));
        if (finished) Children.Add(Text(AppStrings.SettingsPages_SummaryPageAsync_16, 13, Violet, null, new Thickness(0, 6, 0, 0)));
        ShowCatalogStatus();
    }

    private void RenderReview()
    {
        if (latest is not { } server) return;
        Children.Add(Text(AppStrings.SettingsFallback_RenderReview_1, 16, Ink, FontWeights.SemiBold));
        Children.Add(PatternList(server.Patterns));
        Children.Add(new Expander
        {
            Header = AppStrings.SettingsFallback_RenderReview_2, Margin = new Thickness(0, 12, 0, 8),
            Content = PatternList(patterns)
        });
        var actions = Commands();
        actions.Children.Add(Command(AppStrings.SettingsFallback_RenderReview_3, () => { Use(server); Render(); }, !saving));
        actions.Children.Add(Command(AppStrings.SettingsFallback_RenderReview_4, () => _ = SaveAsync(server), !saving && PatternProblem() is null, primary: true));
        Children.Add(actions);
    }

    private StackPanel PatternList(IReadOnlyList<FallbackPattern> records, bool editable = false)
    {
        var list = new StackPanel();
        if (records.Count == 0) list.Children.Add(Text(AppStrings.SettingsFallback_PatternList_1, 14, Secondary));
        for (var i = 0; i < records.Count; i++)
        {
            var index = i;
            var content = PatternCard(records[i]);
            if (editable)
            {
                var actions = Commands();
                actions.Children.Add(Command(AppStrings.GoalViews_Build_2, () => StartEdit(index)));
                actions.Children.Add(Command(AppStrings.SettingsFallback_PatternList_3, () => Move(patterns, index, -1), index > 0));
                actions.Children.Add(Command(AppStrings.SettingsFallback_PatternList_4, () => Move(patterns, index, 1), index + 1 < patterns.Count));
                actions.Children.Add(Command(AppStrings.MemberEditors_AskDelete_1, () => { patterns.RemoveAt(index); Changed(); }));
                content.Children.Add(actions);
            }
            list.Children.Add(SpacedCard(content));
        }
        return list;
    }

    private StackPanel PatternCard(FallbackPattern pattern)
    {
        var card = new StackPanel();
        var persisted = (latest ?? saved)?.Patterns.Any(item => item.Steps.SequenceEqual(pattern.Steps)) == true;
        var active = persisted ? RateLimitFallback.ActiveStep(pattern, accounts, catalog) : null;
        for (var i = 0; i < pattern.Steps.Length; i++)
        {
            var step = pattern.Steps[i];
            var harness = workspace.Harnesses.Label(step.Harness);
            var model = catalog.GetValueOrDefault(step.Harness)?.Models.FirstOrDefault(item => item.Id == step.Model)?.Label ?? step.Model;
            var effort = step.ReasoningEffort is { } effortId ? EffortText.Label(effortId) : i == 0 ? AppStrings.SettingsFallback_PatternCard_1 : null;
            var title = Text(StepTitle(i), 12, i == 0 || i == active ? Violet : Secondary, FontWeights.SemiBold, new Thickness(0, 0, 0, 2));
            var description = Text(string.Join(" · ", new[] { harness, model, effort }.OfType<string>()), 15,
                i == active ? Violet : Ink, i == active ? FontWeights.Bold : FontWeights.SemiBold);
            var row = new StackPanel { Children = { title, description } };
            var margin = new Thickness(0, i == 0 ? 0 : 8, 0, 0);
            if (active == i)
            {
                var highlight = new Border
                {
                    Child = row, Margin = margin, Padding = new Thickness(9, 5, 6, 5), CornerRadius = new CornerRadius(5),
                    Background = new SolidColorBrush(Color.FromArgb(22, 97, 71, 212)), BorderBrush = Violet, BorderThickness = new Thickness(3, 0, 0, 0)
                };
                System.Windows.Automation.AutomationProperties.SetAutomationId(highlight, "fallback-active-step");
                card.Children.Add(highlight);
            }
            else { row.Margin = margin; card.Children.Add(row); }
        }
        if (pattern.Steps.Length == 1)
            card.Children.Add(Text(AppStrings.SettingsFallback_PatternCard_2, 12, Secondary, null, new Thickness(0, 5, 0, 0)));
        return card;
    }

    private void StartEdit(int? index)
    {
        editIndex = index;
        steps = index is { } i ? [.. patterns[i].Steps] : [NewStep(0)];
        Render();
    }

    private void RenderEdit()
    {
        var draft = steps!;
        Children.Add(Text(AppStrings.SettingsFallback_RenderEdit_1, 16, Ink, FontWeights.SemiBold));
        var apply = Command(AppStrings.SettingsFallback_RenderEdit_2, Apply, primary: true);
        var issue = Text("", 13, Red);
        void Validate()
        {
            var problem = EditProblem(draft);
            issue.Text = problem ?? "";
            issue.Visibility = problem is null ? Visibility.Collapsed : Visibility.Visible;
            apply.IsEnabled = problem is null;
        }
        for (var i = 0; i < draft.Count; i++) Children.Add(SpacedCard(EditStep(draft, i, Validate)));
        var buttons = Commands();
        buttons.Children.Add(Command(AppStrings.SettingsFallback_RenderEdit_3, () => { draft.Add(NewStep(draft.Count)); Render(); }, draft.Count < RateLimitFallback.MaxSteps));
        buttons.Children.Add(Command(AppStrings.GoalViews_Build_5, () => { steps = null; Render(); }));
        buttons.Children.Add(apply);
        Children.Add(buttons);
        Children.Add(issue);
        ShowCatalogStatus();
        Validate();

        void Apply()
        {
            if (EditProblem(draft) is not null) return;
            var pattern = new FallbackPattern([.. draft]);
            if (editIndex is { } index) patterns[index] = pattern;
            else patterns.Add(pattern);
            steps = null;
            Changed();
        }
    }

    private StackPanel EditStep(List<FallbackStep> draft, int index, Action validate)
    {
        var panel = new StackPanel();
        panel.Children.Add(Text(StepTitle(index), 15, index == 0 ? Violet : Ink, FontWeights.SemiBold));
        var listed = workspace.Harnesses;
        var harness = EditorFormView.Popup("CLI", HarnessChoices(index, draft[index].Harness).Select(item => new FormOption(item.Id, listed.Answered && item.Retired ? AppStrings.MemberEditors_ModelPicker_1(item.Label) : item.Label)), draft[index].Harness);
        var model = EditorFormView.Popup(AppStrings.MemberEditors_ModelPicker_2, [], null);
        var effort = EditorFormView.Popup(AppStrings.MemberEditors_ModelPicker_3, [], null);
        var missing = Text(AppStrings.SettingsFallback_EditStep_3, 12, Secondary);
        panel.Children.Add(PickerRow("CLI", harness));
        panel.Children.Add(PickerRow(AppStrings.MemberEditors_ModelPicker_2, model));
        panel.Children.Add(missing);
        panel.Children.Add(PickerRow(AppStrings.MemberEditors_ModelPicker_3, effort));
        var updating = false;
        void Fill()
        {
            updating = true;
            var step = draft[index];
            var choices = catalog.GetValueOrDefault(step.Harness)?.Models ?? [];
            var models = choices.Select(item => new FormOption(item.Id, item.Label)).Prepend(new("", AppStrings.SettingsPages_SummaryPageAsync_2)).ToList();
            if (models.All(item => item.Id != step.Model)) models.Add(new(step.Model, AppStrings.SettingsFallback_EditStep_7(step.Model)));
            model.ItemsSource = models;
            model.SelectedValue = step.Model;
            missing.Visibility = choices.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
            var modelEfforts = choices.FirstOrDefault(item => item.Id == step.Model)?.Efforts ?? [];
            var efforts = modelEfforts.Select(id => new FormOption(id, EffortText.Label(id))).Prepend(new("", index == 0 ? AppStrings.SettingsFallback_PatternCard_1 : AppStrings.SettingsFallback_EditStep_9)).ToList();
            if (step.ReasoningEffort is { } current && efforts.All(item => item.Id != current))
                efforts.Add(new(current, AppStrings.SettingsFallback_EditStep_7(EffortText.Label(current))));
            effort.ItemsSource = efforts;
            effort.SelectedValue = step.ReasoningEffort ?? "";
            updating = false;
        }
        Fill();
        harness.SelectionChanged += (_, _) =>
        {
            if (updating || harness.SelectedValue is not string id || id == draft[index].Harness) return;
            draft[index] = new(id, "");
            Fill();
            if (index == 0 && draft.Count > 1) Render(); else validate();   // the move buttons depend on the home harness
        };
        model.SelectionChanged += (_, _) =>
        {
            if (updating || model.SelectedValue is not string id || id == draft[index].Model) return;
            draft[index] = draft[index] with { Model = id, ReasoningEffort = null };
            Fill();
            validate();
        };
        effort.SelectionChanged += (_, _) =>
        {
            if (updating || effort.SelectedValue is not string id) return;
            draft[index] = draft[index] with { ReasoningEffort = id.Length == 0 ? null : id };
            validate();
        };
        if (draft.Count > 1)
        {
            var actions = Commands();
            // A move must not put gemini-web (home only) into a fallback target.
            var webHome = draft[0].Harness == SeatControlApi.GeminiWebId;
            actions.Children.Add(Command(AppStrings.SettingsFallback_PatternList_3, () => Move(draft, index, -1), index > 0 && !(webHome && index == 1)));
            actions.Children.Add(Command(AppStrings.SettingsFallback_PatternList_4, () => Move(draft, index, 1), index + 1 < draft.Count && !(webHome && index == 0)));
            actions.Children.Add(Command(AppStrings.MemberEditors_AskDelete_1, () => { draft.RemoveAt(index); Render(); }));
            panel.Children.Add(actions);
        }
        return panel;
    }

    private HarnessChoice[] HarnessChoices(int index, string current) => workspace.Harnesses.Choices(index == 0 ? HarnessList.FallbackHome : HarnessList.FallbackTarget,
        RateLimitFallback.Choices(index, catalog.ContainsKey(SeatControlApi.GeminiWebId), current), current);
    private FallbackStep NewStep(int index) => new(HarnessList.Default(HarnessChoices(index, ""), "claude"), "");

    private void ShowCatalogStatus()
    {
        if (catalogError is null) return;
        Children.Add(Banner(AppStrings.SettingsFallback_ShowCatalogStatus_1(catalogError)));
        Children.Add(Command(AppStrings.SettingsFallback_ShowCatalogStatus_2, () => _ = ReadCatalogAsync(), !catalogReading));
    }

    private string? PatternProblem()
    {
        if (patterns.Any(pattern => pattern.Steps.Length == 0 || pattern.Steps.Any(step => step.Model.Length == 0)))
            return AppStrings.SettingsFallback_PatternProblem_1;
        return RateLimitFallback.OverlappingHomes(patterns) is { } overlap
            ? AppStrings.SettingsFallback_PatternProblem_2(overlap.First, overlap.Second) : null;
    }

    private string? EditProblem(List<FallbackStep> draft)
    {
        var missing = draft.FindIndex(step => step.Model.Length == 0);
        if (missing >= 0) return AppStrings.SettingsFallback_EditProblem_1(StepTitle(missing));
        var other = patterns.Where((_, i) => i != editIndex).Append(new FallbackPattern([.. draft])).ToArray();
        return RateLimitFallback.OverlappingHomes(other) is null ? null : AppStrings.SettingsFallback_EditProblem_2;
    }

    private void Move<T>(List<T> list, int index, int offset)
    {
        (list[index], list[index + offset]) = (list[index + offset], list[index]);
        if (steps is null) Changed();
        else Render();
    }

    private void Changed() { finished = false; writeMessage = null; Render(); }

    private static Border SpacedCard(StackPanel content)
    {
        var card = Card(content);
        card.Margin = new Thickness(0, 8, 0, 0);
        return card;
    }

    private static StackPanel PickerRow(string label, ComboBox picker)
    {
        var row = new StackPanel { Margin = new Thickness(0, 6, 0, 0) };
        row.Children.Add(Text(label, 12, Secondary));
        row.Children.Add(picker);
        return row;
    }

    private static string StepTitle(int index) => index == 0 ? AppStrings.SettingsFallback_StepTitle_1 : AppStrings.SettingsFallback_StepTitle_2(index);
    private static WrapPanel Commands() => new() { Margin = new Thickness(0, 10, 0, 2) };

    private static Button Command(string label, Action action, bool enabled = true, bool primary = false)
    {
        var button = Capsule(label, primary ? Violet : Fill, primary ? Brushes.White : Violet, 8);
        button.HorizontalAlignment = HorizontalAlignment.Left;
        button.Margin = new Thickness(0, 0, 7, 5);
        button.IsEnabled = enabled;
        button.Click += (_, _) => action();
        return button;
    }
}
