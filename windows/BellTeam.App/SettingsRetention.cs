using System.Diagnostics;
using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Controls;
using BellTeam.Core;
using static BellTeam.App.SettingsUi;

namespace BellTeam.App;

// Settings / 古いデータ (data-retention.md "Settings screen and HTTP"; diagram in docs/windows-architecture.md).
public sealed partial class SettingsWindow
{
    private async Task RetentionPageAsync(CancellationToken token)
    {
        var page = NewPage(SettingsPage.Retention);
        var view = new RetentionView(workspace, token, ShowRetentionRow);
        page.Children.Add(view);
        await view.ReadAsync(reset: true);
    }

    private void ShowRetentionRow(bool offered) => rows[SettingsPage.Retention].Visibility = offered ? Visibility.Visible : Visibility.Collapsed;

    // Only an answer changes the row: any other failure leaves it as it was.
    private async Task LoadRetentionAsync()
    {
        try { await Retention.ReadAsync(workspace.Management.Api, Token); ShowRetentionRow(true); }
        catch (OperationCanceledException) when (Token.IsCancellationRequested) { throw; }
        catch (Exception error) { if (RetentionView.NotOffered(error)) ShowRetentionRow(false); }
    }
}

internal sealed class RetentionView : StackPanel
{
    private static readonly TimeSpan SignInPoll = TimeSpan.FromSeconds(5);
    private static readonly string[] Kinds = ["chat", "workdirs", "transcripts", "lattice", "projects", "throughline"];
    // Deleted without a copy in every mode (data-retention.md "Settings contract").
    private static readonly string[] NoCopyKinds = ["projects", "throughline"];

    private readonly Workspace workspace;
    private readonly CancellationToken token;
    private readonly Action<bool> offered;
    private readonly StackPanel nasForm = new();
    private readonly TextBox serverBox, shareBox, folderBox, userBox;
    private readonly PasswordBox passwordBox = new() { FontSize = 13, Padding = new Thickness(8, 5, 8, 5) };
    private RetentionState? state;
    private string? choice, readError, message;
    private Dictionary<string, RetentionPeriod> days = [];
    private bool unavailable;
    // retention.machine.json: one write at a time, and the reread every 5 s while a drive sign-in is pending.
    private readonly StateMachineRunner machine;
    private bool Sending => machine.Value["write"]!.GetValue<string>() == "sending";

    public RetentionView(Workspace workspace, CancellationToken token, Action<bool> offered)
    {
        this.workspace = workspace; this.token = token; this.offered = offered;
        machine = new(StateMachines.Load("retention", typeof(RetentionView).Assembly), new()
        {
            Clock = new ContextClock(),
            Actions = new Dictionary<string, Action<JsonObject, JsonElement?>> { ["read"] = (_, _) => _ = PollAsync() },
        });
        token.Register(() => machine.Send("CLOSED"));
        (var server, serverBox) = Field(AppStrings.Retention_Server, "");
        (var share, shareBox) = Field(AppStrings.Retention_Share, "");
        (var folder, folderBox) = Field(AppStrings.Retention_Folder, "");
        (var user, userBox) = Field(AppStrings.Retention_User, "");
        System.Windows.Automation.AutomationProperties.SetName(passwordBox, AppStrings.Retention_Password);
        // A filled box hides its hint, so each one keeps a caption.
        static Border Captioned(string caption, UIElement box) { var stack = new StackPanel(); stack.Children.Add(Text(caption, 12, Secondary)); stack.Children.Add(box); return Row(stack); }
        foreach (var box in new[] { server, share, folder, user }) ((TextBlock)box.Children[1]).Text = "";
        nasForm.Children.Add(new GroupCard(Captioned(AppStrings.Retention_Server, server), Captioned(AppStrings.Retention_Share, share), Captioned(AppStrings.Retention_Folder, folder), Captioned(AppStrings.Retention_User, user), Captioned(AppStrings.Retention_Password, passwordBox)));
        token.Register(() => passwordBox.Clear());
    }

    internal static bool NotOffered(Exception error) => Retention.Unavailable(error) || error is BellApiException { Status: HttpStatusCode.Forbidden };

    // reset: take the draft from the saved policy; otherwise the unsaved choice stays.
    public async Task ReadAsync(bool reset)
    {
        if (state is null) { readError = null; Render(); }
        try
        {
            var read = await Retention.ReadAsync(workspace.Management.Api, token);
            token.ThrowIfCancellationRequested();
            var first = state is null;
            state = read; readError = null; unavailable = false; offered(true);
            if (first || reset) ResetDraft(); else KeepDraft();
            if (first) FillNas();
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) when (NotOffered(error)) { unavailable = true; state = null; offered(false); }
        catch (Exception error) { readError = AppStrings.Retention_ReadFailed(UserError.Text(error)); }
        Render();
        if (state is not null && SigningIn) machine.Send("PENDING");   // ignored while the reread already runs
    }

    private bool SigningIn => state?.Destinations.GetValueOrDefault(Retention.Drive)?.SignIn is not null;

    // While a write is being sent the read waits for the next round. A closed page has already left the wait.
    private async Task PollAsync()
    {
        if (!Sending) await ReadAsync(reset: false);
        if (!token.IsCancellationRequested) machine.Send(SigningIn ? "PENDING" : "OVER");
    }

    private void ResetDraft()
    {
        var policy = state!.Policy;
        choice = policy is null ? null : policy.Mode == Retention.DeleteMode ? Retention.DeleteMode : policy.Destination is { } named && state.Destinations.ContainsKey(named) ? named : null;
        days = new(policy?.Days ?? []);
    }

    private void KeepDraft()
    {
        foreach (var (kind, period) in state!.Policy?.Days ?? []) days.TryAdd(kind, period);
        if (choice is not null && choice != Retention.DeleteMode && !state.Destinations.ContainsKey(choice)) choice = null;
    }

    private void FillNas()
    {
        if (state!.Destinations.GetValueOrDefault(Retention.Nas) is not { } nas) return;
        serverBox.Text = nas.Server ?? ""; shareBox.Text = nas.Share ?? ""; folderBox.Text = nas.Folder ?? ""; userBox.Text = nas.User ?? "";
    }

    private Task SaveAsync() => SendAsync(reset: true, async () =>
    {
        var delete = choice == Retention.DeleteMode;
        var policy = new RetentionPolicy(state!.Policy?.Version ?? 1, delete ? Retention.DeleteMode : Retention.MoveMode, delete ? null : choice, days);
        state = state with { Policy = await Retention.SaveAsync(workspace.Management.Api, policy, token) };
        ResetDraft();
    });

    private Task SetNasAsync() => SendAsync(reset: false, async () =>
    {
        var nas = new RetentionNas(serverBox.Text.Trim(), shareBox.Text.Trim(), folderBox.Text.Trim(), userBox.Text.Trim(), passwordBox.Password);
        try { state!.Destinations[Retention.Nas] = await Retention.SetNasAsync(workspace.Management.Api, nas, token); }
        finally { passwordBox.Clear(); }
    });

    private Task SignInAsync() => SendAsync(reset: false, async () => state!.Destinations[Retention.Drive] = await Retention.SignInDriveAsync(workspace.Management.Api, token));

    // An accepted write is applied from its reply, then read again; a refused one keeps the draft and shows why.
    private async Task SendAsync(bool reset, Func<Task> write)
    {
        if (Sending || token.IsCancellationRequested) return;
        machine.Send("SEND"); message = null; Render();
        var accepted = false;
        try { await write(); token.ThrowIfCancellationRequested(); accepted = true; }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (BellApiException error) when (error.Status == HttpStatusCode.UnprocessableEntity) { message = Reason(error.Reason); }
        catch (Exception error) { message = EditorText.Failure(error); }
        finally { machine.Send("WRITTEN"); }
        if (accepted) await ReadAsync(reset); else Render();
    }

    private static string Reason(string? code) => code switch
    {
        "not_configured" => AppStrings.Retention_Reason_not_configured, "unreachable" => AppStrings.Retention_Reason_unreachable, "auth_failed" => AppStrings.Retention_Reason_auth_failed,
        "share_not_found" => AppStrings.Retention_Reason_share_not_found, "marker_missing" => AppStrings.Retention_Reason_marker_missing, "sign_in_pending" => AppStrings.Retention_Reason_sign_in_pending,
        "sign_in_denied" => AppStrings.Retention_Reason_sign_in_denied, "sign_in_expired" => AppStrings.Retention_Reason_sign_in_expired, "destination_full" => AppStrings.Retention_Reason_destination_full,
        "write_refused" => AppStrings.Retention_Reason_write_refused, "copy_mismatch" => AppStrings.Retention_Reason_copy_mismatch, "policy_unreadable" => AppStrings.Retention_Reason_policy_unreadable,
        _ => AppStrings.Retention_Reason_failed
    };

    private static string KindName(string kind) => kind switch
    {
        "chat" => AppStrings.Retention_Kind_chat, "workdirs" => AppStrings.Retention_Kind_workdirs, "transcripts" => AppStrings.Retention_Kind_transcripts,
        "projects" => AppStrings.Retention_Kind_projects, "lattice" => AppStrings.Retention_Kind_lattice, "throughline" => AppStrings.Retention_Kind_throughline, _ => kind
    };

    private void Render()
    {
        Children.Clear();
        if (unavailable) { Children.Add(Note(AppStrings.Retention_NotFound)); return; }
        if (readError is not null) Children.Add(Banner(readError));
        if (state is null)
        {
            Children.Add(readError is null ? Note(AppStrings.Retention_Loading) : Command(AppStrings.ApprovalsWindow_Toolbar_15, () => _ = ReadAsync(reset: true)));
            return;
        }

        var choices = new StackPanel();
        AddChoice(choices, Retention.DeleteMode, AppStrings.Retention_Delete);
        if (state.Destinations.ContainsKey(Retention.Drive)) AddChoice(choices, Retention.Drive, "Google Drive");
        if (state.Destinations.ContainsKey(Retention.Nas)) AddChoice(choices, Retention.Nas, "NAS");
        Children.Add(Card(choices));

        var move = choice is not null && choice != Retention.DeleteMode;
        if (state.Waiting == Retention.NoChoice) Children.Add(Note(AppStrings.Retention_NoChoice));
        else if (choice is not null) Children.Add(Note(move ? AppStrings.Retention_MoveNote : AppStrings.Retention_DeleteNote));

        if (days.Count > 0)
        {
            var kinds = days.Keys.OrderBy(kind => Array.IndexOf(Kinds, kind)).ToArray();
            if (move)
            {
                AddKinds(AppStrings.Retention_GroupMoved, kinds.Except(NoCopyKinds));
                AddKinds(AppStrings.Retention_GroupNoCopy, kinds.Intersect(NoCopyKinds));
            }
            else if (choice == Retention.DeleteMode)
            {
                // Delete mode never touches work folders; their saved period is still sent.
                AddKinds(AppStrings.Retention_GroupDeleted, kinds.Where(kind => kind != "workdirs"));
                AddKinds(AppStrings.Retention_GroupKept, kinds.Where(kind => kind == "workdirs"), kept: true);
            }
            else AddKinds(AppStrings.Retention_Days, kinds);
            if (days.ContainsKey("chat")) Children.Add(Note(AppStrings.Retention_ChatNote));
            if (days.ContainsKey("lattice")) Children.Add(Note(AppStrings.Retention_LatticeNote));
            if (move && days.ContainsKey("workdirs")) Children.Add(Note(AppStrings.Retention_WorkdirsNote));
        }

        if (message is not null) Children.Add(Banner(message));
        var save = Command(AppStrings.Retention_Save, () => _ = SaveAsync(), primary: true);
        save.IsEnabled = choice is not null && !Sending;
        save.Margin = new Thickness(0, 12, 0, 0);
        Children.Add(save);

        if (state.Destinations.GetValueOrDefault(Retention.Nas) is { } nas)
        {
            var section = new StackPanel();
            section.Children.Add(Note(nas.Ready ? AppStrings.Retention_Ready : Reason(nas.Reason)));
            // The form is built once so typed text survives every redraw.
            (nasForm.Parent as Panel)?.Children.Remove(nasForm);
            section.Children.Add(nasForm);
            var connect = Command(AppStrings.Retention_Connect, () => _ = SetNasAsync()); connect.IsEnabled = !Sending; connect.Margin = new Thickness(0, 10, 0, 0);
            section.Children.Add(connect);
            Children.Add(FormSection(AppStrings.Retention_NasHeader, section));
        }

        if (state.Destinations.GetValueOrDefault(Retention.Drive) is { } drive)
        {
            var section = new StackPanel();
            section.Children.Add(Note(drive.Ready ? AppStrings.Retention_Ready : Reason(drive.SignIn is null ? drive.Reason : "sign_in_pending")));
            if (drive.SignIn is { } signIn)
            {
                section.Children.Add(Note(AppStrings.Retention_SignInCode(signIn.UserCode)));
                section.Children.Add(Note(signIn.VerificationUrl));
                section.Children.Add(Command(AppStrings.Retention_OpenSignIn, () => Open(signIn.VerificationUrl)));
            }
            var start = Command(AppStrings.Retention_SignIn, () => _ = SignInAsync()); start.IsEnabled = !Sending; start.Margin = new Thickness(0, 8, 0, 0);
            section.Children.Add(start);
            Children.Add(FormSection(AppStrings.Retention_DriveHeader, section));
        }

        if (state.LastRun is { } run)
        {
            var last = Note(AppStrings.Retention_LastRun(Timeline.LongTime(run.LastRunAt))); last.Margin = new Thickness(0, 24, 0, 0);
            Children.Add(last);
            Children.Add(Note(AppStrings.Retention_Counts(run.Removed, run.Moved, run.Failed.Length)));
            if (run.Blocked is { } blocked) Children.Add(Banner(AppStrings.Retention_Unavailable(Reason(blocked))));
        }
    }

    private void AddKinds(string header, IEnumerable<string> kinds, bool kept = false)
    {
        var group = new GroupCard();
        var options = RetentionPeriod.Choices.Select(period => new FormOption(Id(period), period.Days is { } count ? AppStrings.Retention_DayCount(count) : AppStrings.Retention_Never)).ToArray();
        foreach (var kind in kinds)
        {
            var row = SettingsWindow.Picker(KindName(kind), options, Id(days[kind]), value => days[kind] = RetentionPeriod.Choices.First(period => Id(period) == value));
            row.IsEnabled = !Sending && !kept;
            var note = kind switch { "projects" => AppStrings.Retention_ProjectsNote, "throughline" => AppStrings.Retention_ThroughlineNote, "workdirs" when kept => AppStrings.Retention_WorkdirsKeptNote, _ => null };
            if (note is null) { group.Add(row); continue; }
            var stack = new StackPanel { Children = { row } };
            // Throughline's deletion is final in every mode: danger red.
            stack.Children.Add(Text(note, 12, kind == "throughline" ? Red : Secondary, null, new Thickness(20, 0, 20, 10)));
            group.Add(stack);
        }
        if (kinds.Any()) Children.Add(FormSection(header, group));
    }

    private void AddChoice(Panel panel, string id, string label)
    {
        var button = new RadioButton { Content = label, IsChecked = choice == id, IsEnabled = !Sending, FontSize = 14, Foreground = Ink, Margin = new Thickness(0, 4, 0, 4) };
        button.Checked += (_, _) => { choice = id; Render(); };
        panel.Children.Add(button);
    }

    // The address comes from the server: only a web page is opened.
    private void Open(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttps) return;
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (Exception error) { message = UserError.Text(error); Render(); }
    }

    private static string Id(RetentionPeriod period) => period.Days?.ToString() ?? "never";
    private static TextBlock Note(string text) => Text(text, 13, Secondary, null, new Thickness(0, 8, 0, 0));
    private static Button Command(string label, Action action, bool primary = false)
    {
        var button = Capsule(label, primary ? Violet : Fill, primary ? System.Windows.Media.Brushes.White : Violet, 8);
        button.HorizontalAlignment = HorizontalAlignment.Left;
        button.Click += (_, _) => action();
        return button;
    }
}
