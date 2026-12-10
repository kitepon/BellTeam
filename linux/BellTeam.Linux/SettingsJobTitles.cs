using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

internal static class JobTitleText
{
    // The 409 codes of members/job-titles.md: another change came first, or the request was already decided.
    public static string Error(Exception error) => error is BellApiException { Code: "JOB_TITLES_STALE" or "JOB_TITLES_CHANGED" } ? LinuxStrings.JobTitles_Changed
        : error is BellApiException { Code: "JOB_TITLE_REQUEST_DECIDED" } ? LinuxStrings.JobTitles_Decided : UserError.Text(error);
}

public sealed partial class SettingsWindow
{
    // Render seam (--render-page settings-JobTitles-edit): opens the edit form once the page has read.
    internal static bool RenderJobTitleForm;
    // 役職: pending requests (the server's diff and affected members; approve / reject / all at once) and the master list (human direct edit, baseVersion on every write).
    private async Task JobTitlesPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.JobTitles);
        var content = new StackPanel(); page.Children.Add(content);
        string? notice = null, editing = null, deleting = null; var creating = false;
        async Task LoadAsync()
        {
            content.Children.Clear(); content.Children.Add(Text(LinuxStrings.FeatureEditor_InitializeAsync_1, 13, Secondary));
            try
            {
                var api = workspace.Management.Api;
                var list = await JobTitles.ListAsync(api, token); var requests = await JobTitles.PendingAsync(api, token); token.ThrowIfCancellationRequested();
                Render(list, requests);
            }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { }
            catch (Exception error)
            {
                content.Children.Clear(); content.Children.Add(Banner(LinuxStrings.JobTitles_ReadFailed(JobTitleText.Error(error))));
                var again = Capsule(LinuxStrings.SettingsRatchetRules_Retry, Fill, Ink, 8, 13, new Thickness(12, 6, 12, 6)); again.HorizontalAlignment = HorizontalAlignment.Left; again.Margin = new Thickness(0, 10, 0, 0);
                again.Click += async (_, _) => await LoadAsync(); content.Children.Add(again);
            }
        }
        // One write; the list is read again afterwards whatever happened, so what is shown is what the server holds.
        async Task ActAsync(Func<Task> call)
        {
            if (Busy) return;
            Busy = true; notice = null; deleting = null;
            try { await call(); }
            catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
            catch (Exception error) { notice = JobTitleText.Error(error); }
            finally { Busy = false; }
            await LoadAsync();
        }
        // A bulk decision answers 200 with one result per id; a refused id (stale, already decided) becomes the same error a single decision throws, so ActAsync shows it after the reload.
        async Task BulkAsync(IEnumerable<string> ids, bool approve)
        {
            var failed = (await JobTitles.DecideAllAsync(workspace.Management.Api, ids, approve, token)).FirstOrDefault(result => result.Failed)?.Error;
            if (failed is not null) throw new BellApiException(failed.Code, (System.Net.HttpStatusCode)failed.Status, failed.Code);
        }
        Button Action(string label, Action click, bool danger = false)
        {
            var button = Capsule(label, Fill, danger ? Red : Violet, 8, 13, new Thickness(12, 6, 12, 6)); button.Margin = new Thickness(0, 0, 8, 0); button.Click += (_, _) => click(); return button;
        }
        StackPanel Buttons(params Button[] buttons) { var line = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 10, 0, 0) }; foreach (var button in buttons) line.Children.Add(button); return line; }
        void Render(JobTitleList list, JobTitleRequest[] requests)
        {
            content.Children.Clear();
            if (RenderJobTitleForm) { RenderJobTitleForm = false; editing = list.Titles.FirstOrDefault()?.Id; creating = editing is null; }
            if (notice is not null) content.Children.Add(Banner(notice));
            var api = workspace.Management.Api;
            content.Children.Add(Text(LinuxStrings.JobTitles_Requests, 13, Secondary, FontWeight.SemiBold, new Thickness(0, 14, 0, 0)));
            var pending = requests.Where(request => request.Pending).ToArray();
            if (pending.Length == 0) content.Children.Add(Text(LinuxStrings.JobTitles_NoRequests, 14, Secondary, null, new Thickness(0, 8, 0, 0)));
            if (pending.Length > 1)
            {
                var ids = pending.Select(request => request.Id).ToArray();
                content.Children.Add(Buttons(Action(LinuxStrings.JobTitles_ApproveAll, () => _ = ActAsync(() => BulkAsync(ids, true))), Action(LinuxStrings.JobTitles_RejectAll, () => _ = ActAsync(() => BulkAsync(ids, false)), danger: true)));
            }
            foreach (var request in pending)
            {
                var card = new StackPanel();
                card.Children.Add(Text(LinuxStrings.JobTitles_RequestFrom(request.Requester.Name), 14, Ink, FontWeight.SemiBold));
                if (request.Reason.Length != 0) card.Children.Add(Text(LinuxStrings.JobTitles_Reason(request.Reason), 13, Secondary, null, new Thickness(0, 6, 0, 0)));
                if (request.DiffText.Length != 0) card.Children.Add(Text(request.DiffText, 13, Ink, null, new Thickness(0, 8, 0, 0)));
                foreach (var bot in request.AffectedBots)
                    card.Children.Add(Text(LinuxStrings.JobTitles_Affected(bot.Name, bot.FromText.Length == 0 ? LinuxStrings.JobTitles_None : bot.FromText, bot.ToText.Length == 0 ? LinuxStrings.JobTitles_None : bot.ToText), 12, Secondary, null, new Thickness(0, 4, 0, 0)));
                card.Children.Add(Buttons(Action(LinuxStrings.JobTitles_Approve, () => _ = ActAsync(() => JobTitles.DecideAsync(api, request.Id, true, token))), Action(LinuxStrings.JobTitles_Reject, () => _ = ActAsync(() => JobTitles.DecideAsync(api, request.Id, false, token)), danger: true)));
                var holder = Card(card); holder.Margin = new Thickness(0, 10, 0, 0); content.Children.Add(holder);
            }
            content.Children.Add(Text(LinuxStrings.JobTitles_List, 13, Secondary, FontWeight.SemiBold, new Thickness(0, 22, 0, 0)));
            if (list.Titles.Length == 0) content.Children.Add(Text(LinuxStrings.JobTitles_Empty, 14, Secondary, null, new Thickness(0, 8, 0, 0)));
            foreach (var title in list.Titles)
            {
                var card = new StackPanel();
                card.Children.Add(Text(title.Name, 14, Ink, FontWeight.SemiBold));
                var rules = Text(title.Rules, 13, Secondary, null, new Thickness(0, 6, 0, 0)); rules.MaxHeight = 72; rules.TextTrimming = TextTrimming.CharacterEllipsis; card.Children.Add(rules);
                // The first press asks (the message names what happens to the members), the second deletes.
                if (deleting == title.Id) card.Children.Add(Text(LinuxStrings.JobTitles_DeleteMessage(title.Name), 12.5, Red, FontWeight.SemiBold, new Thickness(0, 8, 0, 0)));
                card.Children.Add(Buttons(
                    Action(LinuxStrings.JobTitles_Edit, () => { editing = title.Id; creating = false; deleting = null; Render(list, requests); }),
                    Action(LinuxStrings.JobTitles_Delete, () => { if (deleting == title.Id) _ = ActAsync(() => JobTitles.DeleteAsync(api, title.Id, list.Version, token)); else { deleting = title.Id; Render(list, requests); } }, danger: true)));
                var holder = Card(card); holder.Margin = new Thickness(0, 10, 0, 0); content.Children.Add(holder);
            }
            if (editing is null && !creating) { var add = Capsule(LinuxStrings.JobTitles_Add, Violet, Brushes.White, 8, 13, new Thickness(14, 8, 14, 8)); add.Click += (_, _) => { creating = true; Render(list, requests); }; add.Margin = new Thickness(0, 14, 0, 0); add.HorizontalAlignment = HorizontalAlignment.Left; content.Children.Add(add); return; }
            var current = list.Titles.FirstOrDefault(title => title.Id == editing);
            var name = Field(LinuxStrings.JobTitles_Name, current?.Name ?? ""); var body = Field(LinuxStrings.JobTitles_Rules, current?.Rules ?? "", multiline: true, minHeight: 200);
            var form = new StackPanel();
            // The hint shows only while a field is empty, so each field carries its own label.
            form.Children.Add(Text(LinuxStrings.JobTitles_Name, 12, Secondary, FontWeight.SemiBold)); form.Children.Add(name.Element);
            form.Children.Add(Text(LinuxStrings.JobTitles_Rules, 12, Secondary, FontWeight.SemiBold, new Thickness(0, 10, 0, 0))); form.Children.Add(body.Element);
            var save = Action(LinuxStrings.EditorForm_SaveLabel_1, () => _ = ActAsync(async () =>
            {
                if (current is null) await JobTitles.CreateAsync(api, (name.Box.Text ?? "").Trim(), body.Box.Text ?? "", list.Version, token);
                else await JobTitles.UpdateAsync(api, current.Id, (name.Box.Text ?? "").Trim(), body.Box.Text ?? "", list.Version, token);
                editing = null; creating = false;
            }));
            form.Children.Add(Buttons(save, Action(LinuxStrings.JobTitles_Cancel, () => { editing = null; creating = false; Render(list, requests); })));
            var formCard = Card(form); formCard.Margin = new Thickness(0, 14, 0, 0); content.Children.Add(formCard);
        }
        // The change notice reads the page again, but never over an open form or a running write.
        void Live() { if (!Busy && editing is null && !creating) _ = LoadAsync(); }
        JobTitlesLive += Live; token.Register(() => JobTitlesLive -= Live);
        await LoadAsync();
    }
}
