using System.Windows;
using System.Windows.Controls;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

internal static class JobTitleText
{
    // The 409 codes of members/job-titles.md: another change came first, or the request was already decided.
    public static string Error(Exception error) => error is BellApiException { Code: { } code } && Code(code) is { } known ? known : UserError.Text(error);
    public static string? Code(string code) => code is "JOB_TITLES_STALE" or "JOB_TITLES_CHANGED" ? AppStrings.JobTitles_Changed : code == "JOB_TITLE_REQUEST_DECIDED" ? AppStrings.JobTitles_Decided : null;
}

public sealed partial class SettingsWindow
{
    // 役職: pending requests (the server's diff and affected members, approve / reject / all at once) and the master list (human direct edit, baseVersion on every write).
    private async Task JobTitlesPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.JobTitles);
        var content = new StackPanel(); page.Children.Add(content);
        string? notice = null, editing = null; var creating = false;
        async Task LoadAsync()
        {
            content.Children.Clear(); content.Children.Add(Loading(AppStrings.FeatureEditor_InitializeAsync_1));
            try
            {
                var api = workspace.Management.Api;
                var list = await JobTitles.ListAsync(api, token); var requests = await JobTitles.PendingAsync(api, token); token.ThrowIfCancellationRequested();
                Render(list, requests);
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { }
            catch (Exception error)
            {
                content.Children.Clear(); content.Children.Add(Banner(AppStrings.JobTitles_ReadFailed(JobTitleText.Error(error))));
                var again = Capsule(AppStrings.ApprovalsWindow_Toolbar_15, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); again.HorizontalAlignment = HorizontalAlignment.Left; again.Margin = new Thickness(0, 10, 0, 0); again.FontWeight = FontWeights.Normal;
                again.Click += async (_, _) => await LoadAsync(); content.Children.Add(again);
            }
        }
        // One write; the list is read again afterwards whatever happened, so what is shown is what the server holds.
        async Task ActAsync(Func<Task> call)
        {
            if (Busy) return;
            Busy = true; notice = null;
            try { await call(); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { notice = JobTitleText.Error(error); }
            finally { Busy = false; }
            await LoadAsync();
        }
        Button Action(string label, Action click, bool danger = false)
        {
            var button = Capsule(label, Fill, danger ? Red : Violet, 8, 13, new Thickness(12, 6, 12, 6)); button.Margin = new Thickness(0, 0, 8, 0); button.Click += (_, _) => click(); return button;
        }
        StackPanel Buttons(params Button[] buttons) { var line = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 10, 0, 0) }; foreach (var button in buttons) line.Children.Add(button); return line; }
        void Render(JobTitleList list, JobTitleRequest[] requests)
        {
            content.Children.Clear();
            if (notice is not null) content.Children.Add(Banner(notice));
            var api = workspace.Management.Api;
            content.Children.Add(Text(AppStrings.JobTitles_Requests, 13, Secondary, FontWeights.SemiBold, new Thickness(0, 14, 0, 0)));
            var pending = requests.Where(request => request.Pending).ToArray();
            if (pending.Length == 0) content.Children.Add(Text(AppStrings.JobTitles_NoRequests, 14, Secondary, null, new Thickness(0, 8, 0, 0)));
            if (pending.Length > 1)
            {
                var ids = pending.Select(request => request.Id).ToArray();
                content.Children.Add(Buttons(Action(AppStrings.JobTitles_ApproveAll, () => _ = ActAsync(async () => { var results = await JobTitles.DecideAllAsync(api, ids, true, token); if (results.FirstOrDefault(result => result.Failed) is { Error: { } refused }) notice = JobTitleText.Code(refused.Code) ?? refused.Code; })), Action(AppStrings.JobTitles_RejectAll, () => _ = ActAsync(async () => { var results = await JobTitles.DecideAllAsync(api, ids, false, token); if (results.FirstOrDefault(result => result.Failed) is { Error: { } refused }) notice = JobTitleText.Code(refused.Code) ?? refused.Code; }), danger: true)));
            }
            foreach (var request in pending)
            {
                var card = new StackPanel();
                card.Children.Add(Text(AppStrings.JobTitles_RequestFrom(request.Requester.Name), 14, Ink, FontWeights.SemiBold));
                if (request.Reason.Length != 0) card.Children.Add(Text(AppStrings.JobTitles_Reason(request.Reason), 13, Secondary, null, new Thickness(0, 6, 0, 0)));
                if (request.DiffText.Length != 0) card.Children.Add(Text(request.DiffText, 13, Ink, null, new Thickness(0, 8, 0, 0)));
                foreach (var bot in request.AffectedBots)
                    card.Children.Add(Text(AppStrings.JobTitles_Affected(bot.Name, bot.FromText.Length == 0 ? AppStrings.JobTitles_None : bot.FromText, bot.ToText.Length == 0 ? AppStrings.JobTitles_None : bot.ToText), 12, Secondary, null, new Thickness(0, 4, 0, 0)));
                card.Children.Add(Buttons(Action(AppStrings.JobTitles_Approve, () => _ = ActAsync(() => JobTitles.DecideAsync(api, request.Id, true, token))), Action(AppStrings.JobTitles_Reject, () => _ = ActAsync(() => JobTitles.DecideAsync(api, request.Id, false, token)), danger: true)));
                var holder = Card(card); holder.Margin = new Thickness(0, 10, 0, 0); content.Children.Add(holder);
            }
            content.Children.Add(Text(AppStrings.JobTitles_List, 13, Secondary, FontWeights.SemiBold, new Thickness(0, 22, 0, 0)));
            if (list.Titles.Length == 0) content.Children.Add(Text(AppStrings.JobTitles_Empty, 14, Secondary, null, new Thickness(0, 8, 0, 0)));
            foreach (var title in list.Titles)
            {
                var card = new StackPanel();
                card.Children.Add(Text(title.Name, 14, Ink, FontWeights.SemiBold));
                var rules = Text(title.Rules, 13, Secondary, null, new Thickness(0, 6, 0, 0)); rules.MaxHeight = 72; rules.TextTrimming = TextTrimming.CharacterEllipsis; card.Children.Add(rules);
                card.Children.Add(Buttons(
                    Action(AppStrings.JobTitles_Edit, () => { editing = title.Id; creating = false; Render(list, requests); }),
                    Action(AppStrings.JobTitles_Delete, () => { if (ConfirmationWindow.Ask(AppStrings.JobTitles_DeleteTitle, AppStrings.JobTitles_DeleteMessage(title.Name))) _ = ActAsync(() => JobTitles.DeleteAsync(api, title.Id, list.Version, token)); }, danger: true)));
                var holder = Card(card); holder.Margin = new Thickness(0, 10, 0, 0); content.Children.Add(holder);
            }
            if (editing is null && !creating) { var add = MainButton(AppStrings.JobTitles_Add); add.Click += (_, _) => { creating = true; Render(list, requests); }; add.Margin = new Thickness(0, 14, 0, 0); content.Children.Add(add); return; }
            var current = list.Titles.FirstOrDefault(title => title.Id == editing);
            var name = Field(AppStrings.JobTitles_Name, current?.Name ?? ""); var body = Field(AppStrings.JobTitles_Rules, current?.Rules ?? "", multiline: true, minHeight: 200);
            var form = new StackPanel(); form.Children.Add(name.Element); form.Children.Add(body.Element);
            var save = Action(AppStrings.EditorForm_SaveLabel_1, () => _ = ActAsync(async () =>
            {
                if (current is null) await JobTitles.CreateAsync(api, name.Box.Text.Trim(), body.Box.Text, list.Version, token);
                else await JobTitles.UpdateAsync(api, current.Id, name.Box.Text.Trim(), body.Box.Text, list.Version, token);
                editing = null; creating = false;
            }));
            form.Children.Add(Buttons(save, Action(AppStrings.JobTitles_Cancel, () => { editing = null; creating = false; Render(list, requests); })));
            var formCard = Card(form); formCard.Margin = new Thickness(0, 14, 0, 0); content.Children.Add(formCard);
        }
        await LoadAsync();
    }
}
