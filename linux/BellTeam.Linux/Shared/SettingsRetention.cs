using System.Globalization;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Linux;

public sealed partial class SettingsWindow
{
    // The entry appears only when the server has the feature (404 / 503 = older server).
    private bool retentionOffered;
    private async Task ProbeRetentionAsync()
    {
        try { await Retention.ReadAsync(workspace.Management.Api, Token); }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { return; }
        catch (Exception error) when (Retention.Unavailable(error)) { return; }
        // Any other failure is shown on the page, which retries.
        catch (Exception) { }
        retentionOffered = true;
        if (rows.TryGetValue(SettingsPage.Retention, out var row)) row.IsVisible = true;
    }

    private async Task RetentionPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Retention);
        var view = new RetentionView(workspace, token, saving => Busy = saving);
        page.Children.Add(view);
        await view.LoadAsync();
    }
}

// docs/architecture/modules/runtime/data-retention.md "Settings screen and HTTP".
internal sealed class RetentionView : StackPanel
{
    private readonly LinuxWorkspace workspace;
    private readonly CancellationToken token;
    private readonly Action<bool> setBusy;
    private readonly TextBox server, share, folder, user, password;
    private readonly StackPanel nasFields = new();
    private RetentionState? state;
    // What the screen holds until it is saved: null choice = nothing selected (unreadable policy).
    private string? choice, readError, message;
    private Dictionary<string, RetentionPeriod> days = [];
    private bool working, saved;
    private int failures;

    public RetentionView(LinuxWorkspace workspace, CancellationToken token, Action<bool> setBusy)
    {
        this.workspace = workspace; this.token = token; this.setBusy = setBusy;
        (var serverField, server) = Field(LinuxStrings.Retention_Server, "");
        (var shareField, share) = Field(LinuxStrings.Retention_Share, "");
        (var folderField, folder) = Field(LinuxStrings.Retention_Folder, "");
        (var userField, user) = Field(LinuxStrings.Retention_User, "");
        password = SecretBox(LinuxStrings.Retention_Password); password.PlaceholderText = LinuxStrings.Retention_Password; password.PlaceholderForeground = Secondary;
        foreach (var field in new Control[] { serverField, shareField, folderField, userField, password })
        {
            var card = Card(field); card.Margin = new Thickness(0, 6, 0, 0); nasFields.Children.Add(card);
        }
    }

    // A failed read retries on the capped backoff until it works (client rule), behind the page; a refusal or an older server does not.
    public async Task LoadAsync()
    {
        Render();
        try { Take(await Retention.ReadAsync(workspace.Management.Api, token), fill: true); readError = null; }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error)
        {
            readError = LinuxStrings.Retention_ReadFailed(UserError.Text(error));
            var refused = Retention.Unavailable(error) || error is BellApiException { Status: System.Net.HttpStatusCode.Unauthorized or System.Net.HttpStatusCode.Forbidden };
            Render();
            if (!refused) _ = RetryAsync();
            return;
        }
        Render();
        _ = FollowSignInAsync();
    }

    private async Task RetryAsync()
    {
        try { await workspace.RetryDelayAsync(failures++, token); }
        catch (OperationCanceledException) { return; }
        await LoadAsync();
    }

    private void Take(RetentionState read, bool fill)
    {
        state = read;
        if (!fill) return;
        choice = read.Policy is not { } policy ? null : policy.Mode == Retention.DeleteMode ? Retention.DeleteMode : policy.Destination;
        days = new(read.Policy?.Days ?? []);
        if (read.Destinations.GetValueOrDefault(Retention.Nas) is { } nas) { server.Text = nas.Server; share.Text = nas.Share; folder.Text = nas.Folder; user.Text = nas.User; }
    }

    // Google's device sign-in finishes in a browser; the state is read until the code is gone.
    private bool following;
    private async Task FollowSignInAsync()
    {
        if (following) return;
        following = true;
        try
        {
            while (!token.IsCancellationRequested && state?.Destinations.GetValueOrDefault(Retention.Drive)?.SignIn is not null)
            {
                await Task.Delay(TimeSpan.FromSeconds(5), token);
                try { Take(await Retention.ReadAsync(workspace.Management.Api, token), fill: false); Render(); }
                catch (Exception error) when (error is not OperationCanceledException) { message = LinuxStrings.Retention_ReadFailed(UserError.Text(error)); Render(); }
            }
        }
        catch (OperationCanceledException) { }
        finally { following = false; }
    }

    private async Task WriteAsync(Func<Task> write)
    {
        if (working || token.IsCancellationRequested) return;
        working = true; saved = false; message = null; setBusy(true); Render();
        try { await write(); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { setBusy(false); return; }
        catch (Exception error) { message = Explain(error); }
        working = false; setBusy(false);
        if (token.IsCancellationRequested) return;
        Render();
    }

    private static string Explain(Exception error) => error switch
    {
        BellApiException { Status: System.Net.HttpStatusCode.UnprocessableEntity, Reason: { } reason } => ReasonText(reason),
        BellApiException { Status: System.Net.HttpStatusCode.BadRequest } => LinuxStrings.Retention_Invalid,
        _ => EditorText.Failure(error)
    };

    internal static string ReasonText(string reason) => reason switch
    {
        "not_configured" => LinuxStrings.Retention_not_configured, "unreachable" => LinuxStrings.Retention_unreachable,
        "auth_failed" => LinuxStrings.Retention_auth_failed, "share_not_found" => LinuxStrings.Retention_share_not_found,
        "marker_missing" => LinuxStrings.Retention_marker_missing, "sign_in_pending" => LinuxStrings.Retention_sign_in_pending,
        "sign_in_denied" => LinuxStrings.Retention_sign_in_denied, "sign_in_expired" => LinuxStrings.Retention_sign_in_expired,
        "destination_full" => LinuxStrings.Retention_destination_full, "write_refused" => LinuxStrings.Retention_write_refused,
        "copy_mismatch" => LinuxStrings.Retention_copy_mismatch, "policy_unreadable" => LinuxStrings.Retention_policy_unreadable,
        _ => LinuxStrings.Retention_failed
    };

    private static string KindName(string kind) => kind switch
    {
        "chat" => LinuxStrings.Retention_KindChat, "workdirs" => LinuxStrings.Retention_KindWorkdirs, "transcripts" => LinuxStrings.Retention_KindTranscripts,
        "projects" => LinuxStrings.Retention_KindProjects, "lattice" => LinuxStrings.Retention_KindLattice,
        "throughline" => LinuxStrings.Retention_KindThroughline, _ => kind
    };

    // "Settings contract": the order of the kinds inside a group; a kind the app does not know goes after them.
    private static readonly string[] KindOrder = ["chat", "workdirs", "transcripts", "lattice", "projects", "throughline"];

    private static string PeriodName(RetentionPeriod period) => period.Days is { } count ? LinuxStrings.Retention_Days(count) : LinuxStrings.Retention_Never;

    private void Render()
    {
        Children.Clear();
        if (readError is not null) Children.Add(Banner(readError));
        if (state is null) { if (readError is null) Children.Add(Text(LinuxStrings.Retention_Loading, 13, Secondary)); return; }
        if (state.Waiting == Retention.NoChoice) Children.Add(Banner(LinuxStrings.Retention_NoChoice));
        else if (state.LastRun?.Blocked is { } blocked) Children.Add(Banner(LinuxStrings.Retention_Unavailable(ReasonText(blocked))));
        else if (state.Policy is null) Children.Add(Banner(LinuxStrings.Retention_policy_unreadable));

        Children.Add(Choice(Retention.DeleteMode, LinuxStrings.Retention_DeleteChoice));
        if (state.Destinations.ContainsKey(Retention.Nas)) Children.Add(Choice(Retention.Nas, LinuxStrings.Retention_NasChoice));
        if (state.Destinations.ContainsKey(Retention.Drive)) Children.Add(Choice(Retention.Drive, LinuxStrings.Retention_DriveChoice));
        // While the run is held the screen does not say that old data is deleted.
        if (choice == Retention.DeleteMode && state.Waiting != Retention.NoChoice) Children.Add(Note(LinuxStrings.Retention_DeleteText));
        if (choice is Retention.Nas or Retention.Drive) Children.Add(Note(LinuxStrings.Retention_MoveText));

        if (choice == Retention.Nas) Children.Add(NasPanel());
        if (choice == Retention.Drive) Children.Add(DrivePanel());

        if (days.Count > 0)
        {
            Children.Add(Text(LinuxStrings.Retention_Periods, 16, Ink, FontWeight.SemiBold, new Thickness(0, 14, 0, 0)));
            // Grouped by what the chosen mode does to the data: moved / deleted without a copy, or deleted / left alone.
            var move = choice != Retention.DeleteMode;
            var kinds = days.Keys.OrderBy(kind => Array.IndexOf(KindOrder, kind) is var at && at < 0 ? KindOrder.Length : at)
                .ToLookup(kind => move ? kind is "projects" or "throughline" : kind == "workdirs");
            Group(move ? LinuxStrings.Retention_GroupMoved : LinuxStrings.Retention_GroupDeleted, kinds[false], move);
            Group(move ? LinuxStrings.Retention_GroupNoCopy : LinuxStrings.Retention_GroupKept, kinds[true], move);
        }

        if (message is not null) Children.Add(Banner(message));
        if (saved) Children.Add(Text(LinuxStrings.Retention_Saved, 13, Secondary, null, new Thickness(0, 8, 0, 0)));
        var save = Command(LinuxStrings.Retention_Save, () => _ = SaveAsync(), !working && choice is not null, primary: true);
        save.Margin = new Thickness(0, 12, 0, 0); Children.Add(save);

        if (state.LastRun is { } run)
        {
            Children.Add(Text(LinuxStrings.Retention_LastRun, 16, Ink, FontWeight.SemiBold, new Thickness(0, 18, 0, 0)));
            Children.Add(Note(run.LastRunAt.ToLocalTime().ToString("g", CultureInfo.CurrentCulture)));
            if (run.Blocked is { } why) Children.Add(Note(ReasonText(why)));
            Children.Add(Note(LinuxStrings.Retention_Counts(run.Removed, run.Moved, run.Failed.Length)));
        }
    }

    private void Group(string title, IEnumerable<string> kinds, bool move)
    {
        if (!kinds.Any()) return;
        Children.Add(Text(title, 13, Secondary, FontWeight.SemiBold, new Thickness(0, 14, 0, 0)));
        foreach (var kind in kinds)
        {
            var period = days[kind];
            var row = new DockPanel { Margin = new Thickness(0, 8, 0, 0) };
            var picker = FormKit.Popup(KindName(kind), RetentionPeriod.Choices.Select(option => new FormOption(option.Days?.ToString(CultureInfo.InvariantCulture) ?? "never", PeriodName(option))), period.Days?.ToString(CultureInfo.InvariantCulture) ?? "never");
            // Delete mode never touches work folders; the saved period is still sent.
            picker.IsEnabled = !working && (move || kind != "workdirs");
            picker.SelectionChanged += (_, _) => { if (picker.SelectedId() is { } id) { days[kind] = id == "never" ? RetentionPeriod.Never : new(int.Parse(id, CultureInfo.InvariantCulture)); saved = false; } };
            DockPanel.SetDock(picker, Dock.Right); row.Children.Add(picker);
            var label = Text(KindName(kind), 14, Ink); label.VerticalAlignment = VerticalAlignment.Center; row.Children.Add(label);
            Children.Add(row);
            if (kind == "chat") Children.Add(Note(LinuxStrings.Retention_ChatNote));
            if (kind == "lattice") Children.Add(Note(LinuxStrings.Retention_LatticeNote));
            if (kind == "workdirs") Children.Add(Note(move ? LinuxStrings.Retention_WorkdirsNote : LinuxStrings.Retention_WorkdirsKeptNote));
            if (kind == "projects") Children.Add(Note(LinuxStrings.Retention_ProjectsNote));
            // Red in both modes: it is deleted without a copy.
            if (kind == "throughline") Children.Add(Text(LinuxStrings.Retention_ThroughlineNote, 13, Red, null, new Thickness(0, 6, 0, 0)));
        }
    }

    private static TextBlock Note(string text) => Text(text, 13, Secondary, null, new Thickness(0, 6, 0, 0));

    private RadioButton Choice(string id, string label)
    {
        var radio = Violeted(new RadioButton { Content = label, GroupName = "retention", IsChecked = choice == id, IsEnabled = !working, Foreground = Ink });
        radio.Click += (_, _) => { choice = id; saved = false; message = null; Render(); };
        return radio;
    }

    private Task SaveAsync() => WriteAsync(async () =>
    {
        var move = choice != Retention.DeleteMode;
        var policy = await Retention.SaveAsync(workspace.Management.Api, new(1, move ? Retention.MoveMode : Retention.DeleteMode, move ? choice : null, days), token);
        // A saved choice ends the hold.
        Take(state! with { Policy = policy, Waiting = null }, fill: true);
        saved = true;
        Take(await Retention.ReadAsync(workspace.Management.Api, token), fill: true);
    });

    private StackPanel NasPanel()
    {
        var panel = new StackPanel { Margin = new Thickness(0, 6, 0, 0) };
        if (nasFields.Parent is Panel old) old.Children.Remove(nasFields);
        nasFields.IsEnabled = !working;
        panel.Children.Add(nasFields);
        var nas = state!.Destinations[Retention.Nas];
        if (working) panel.Children.Add(Note(LinuxStrings.Retention_Connecting));
        else if (nas.Ready) panel.Children.Add(Note(LinuxStrings.Retention_Ready));
        else if (nas.Reason is { } reason) panel.Children.Add(Note(ReasonText(reason)));
        var connect = Command(LinuxStrings.Retention_Connect, () => _ = WriteAsync(async () =>
        {
            var request = new RetentionNas(server.Text?.Trim() ?? "", share.Text?.Trim() ?? "", folder.Text?.Trim() ?? "", user.Text?.Trim() ?? "", password.Text ?? "", nas.Port);
            var set = await Retention.SetNasAsync(workspace.Management.Api, request, token);
            password.Text = "";
            state!.Destinations[Retention.Nas] = set;
        }), !working);
        connect.Margin = new Thickness(0, 8, 0, 0); panel.Children.Add(connect);
        return panel;
    }

    private StackPanel DrivePanel()
    {
        var panel = new StackPanel { Margin = new Thickness(0, 6, 0, 0) };
        var drive = state!.Destinations[Retention.Drive];
        if (drive.SignIn is { } signIn)
        {
            panel.Children.Add(Note(LinuxStrings.Retention_SignInStep));
            panel.Children.Add(new SelectableTextBlock { Text = signIn.UserCode, FontSize = 24, FontWeight = FontWeight.Bold, Foreground = Ink, Margin = new Thickness(0, 6, 0, 0) });
            panel.Children.Add(new SelectableTextBlock { Text = signIn.VerificationUrl, FontSize = 13, Foreground = Ink, TextWrapping = TextWrapping.Wrap });
            var open = Command(LinuxStrings.Retention_OpenPage, () => { if (TopLevel.GetTopLevel(this)?.Launcher is { } launcher) _ = launcher.LaunchUriAsync(new Uri(signIn.VerificationUrl)); });
            open.Margin = new Thickness(0, 8, 0, 0); panel.Children.Add(open);
        }
        else if (drive.Ready) panel.Children.Add(Note(LinuxStrings.Retention_Ready));
        else if (drive.Reason is { } reason) panel.Children.Add(Note(ReasonText(reason)));
        var start = Command(LinuxStrings.Retention_SignIn, () => _ = SignInAsync(), !working);
        start.Margin = new Thickness(0, 8, 0, 0); panel.Children.Add(start);
        return panel;
    }

    private async Task SignInAsync()
    {
        await WriteAsync(async () => state!.Destinations[Retention.Drive] = await Retention.SignInDriveAsync(workspace.Management.Api, token));
        await FollowSignInAsync();
    }

    private static Button Command(string label, Action action, bool enabled = true, bool primary = false)
    {
        var button = Capsule(label, primary ? Violet : Fill, primary ? Brushes.White : Violet, 8);
        button.HorizontalAlignment = HorizontalAlignment.Left; button.IsEnabled = enabled;
        button.Click += (_, _) => action();
        return button;
    }
}
