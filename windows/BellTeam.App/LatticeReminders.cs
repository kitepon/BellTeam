using System.Net;
using System.Net.Http;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using BellTeam.Core;
using static BellTeam.App.LatticeLook;

namespace BellTeam.App;

/// <summary>
/// One reminder switch (screen-spec "工程表の設定": a chart's, GET/PUT /api/lattice/charts/{id}/reminders; or, with no project, the global default, GET/PUT /api/lattice/reminders/default): the last value the server confirmed and the one request in flight.
/// Reads when it opens and on reconnect; one PUT {enabled} per change; a failed PUT is reconciled by reading the server, never by sending it again. Saves nothing: the server owns the value.
/// </summary>
internal sealed class LatticeReminderModel : IDisposable
{
    internal static string Loading  => AppStrings.LatticeReminders_Loading_1;
    internal static string Saving  => AppStrings.LatticeReminders_Saving_1;
    internal static string SaveFailure  => AppStrings.LatticeReminders_SaveFailure_1;
    internal static string OldServer  => AppStrings.LatticeReminders_OldServer_1;
    internal static string Forbidden  => AppStrings.LatticeReminders_Forbidden_1;
    private sealed record Setting(string Schema, string ProjectId, bool? Enabled);

    private readonly BellApi api;
    private readonly string? projectId;
    private readonly string path, oldServer;
    private readonly Func<TimeSpan, CancellationToken, Task> delay;
    private readonly CancellationTokenSource lifetime;
    private CancellationTokenSource? backoff;
    // lattice-reminders.machine.json: an event is the name of the state asked for.
    private readonly StateMachineRunner machine = new(StateMachines.Load("lattice-reminders", typeof(LatticeReminderModel).Assembly));
    private string Phase => machine.Value.GetValue<string>();
    private bool working => Phase != "idle";
    private bool saving => Phase is "saving" or "saving-asked";

    public LatticeReminderModel(BellApi api, string? projectId, CancellationToken connection, Func<TimeSpan, CancellationToken, Task>? delay = null)
    {
        this.api = api; this.projectId = projectId; this.delay = delay ?? Task.Delay;
        path = projectId is null ? "/api/lattice/reminders/default" : $"/api/lattice/charts/{Uri.EscapeDataString(projectId)}/reminders";
        oldServer = projectId is null ? AppStrings.LatticeReminders_OldServerDefault_1 : OldServer;
        lifetime = CancellationTokenSource.CreateLinkedTokenSource(connection);
        Status = Loading;
    }

    /// <summary>The value the server last confirmed; null until one is read (kept through a failed read).</summary>
    public bool? Confirmed { get; private set; }
    public string Status { get; private set; }
    /// <summary>The switch can be used: nothing is being read or saved.</summary>
    public bool Ready { get; private set; }
    public bool CanRetry { get; private set; }
    /// <summary>The chart is gone: offer the way back to the list.</summary>
    public bool Missing { get; private set; }
    public bool SaveFailed { get; private set; }
    public event Action? Changed;
    private CancellationToken Token => lifetime.Token;

    public void Dispose() { lifetime.Cancel(); lifetime.Dispose(); }

    /// <summary>Opens and reconnects, and 読み直す: asks the server now, or ends the wait of a running retry.</summary>
    public void Refresh()
    {
        if (Token.IsCancellationRequested) return;
        if (saving) machine.Send("saving-asked");
        else if (backoff is { } wait) wait.Cancel();
        else if (!working) _ = RunAsync();
    }

    /// <summary>One PUT with the wanted value. The switch is disabled while a request runs, so this is asked only when Ready.</summary>
    public Task SetAsync(bool enabled) => Ready && enabled != Confirmed ? RunAsync(enabled) : Task.CompletedTask;

    internal async Task RunAsync(bool? desired = null)
    {
        machine.Send(desired is null ? "reading" : "saving");
        try
        {
            if (desired is { } enabled)
            {
                SaveFailed = false;
                Show(Saving);
                try
                {
                    Confirm(await api.WriteAsync<Setting>(HttpMethod.Put, path, new { enabled }, Token));
                    if (Phase != "saving-asked") { Show("", ready: true); return; }
                }
                catch (Exception) when (Token.IsCancellationRequested) { return; }
                catch (BellApiException error) when (error.RequiresLogin) { SaveFailed = true; Show(LatticeChart.LoginRequired); return; }
                // An uncertain write is never sent again: the read below shows what the server holds.
                catch (Exception) { SaveFailed = true; }
                finally { machine.Send("reading"); }
            }
            await ReadAsync();
        }
        finally { machine.Send("idle"); }
    }

    private async Task ReadAsync()
    {
        for (var attempt = 0; !Token.IsCancellationRequested; attempt++)
        {
            Show(Loading);
            try
            {
                Confirm(await api.GetAsync<Setting>(path, Token));
                Show("", ready: true);
                return;
            }
            catch (Exception) when (Token.IsCancellationRequested) { return; }
            catch (BellApiException error) when (error.RequiresLogin) { Show(LatticeChart.LoginRequired); return; }
            catch (BellApiException error) when (error is { Status: HttpStatusCode.NotFound, Code: "NOT_FOUND" }) { Show(oldServer); return; }
            catch (BellApiException error) when (error is { Status: HttpStatusCode.NotFound, Code: "LATTICE_CHART_NOT_FOUND" }) { Show(LatticeChart.NotFound, missing: true); return; }
            catch (BellApiException error) when (error.Status == HttpStatusCode.Forbidden) { Show(Forbidden, retry: true); return; }
            catch (Exception error)
            {
                var reason = error switch
                {
                    BellApiException { Status: HttpStatusCode.ServiceUnavailable } => AppStrings.LatticeReminders_ReadAsync_1,
                    BellApiException { Status: null } => AppStrings.LatticeReminders_ReadAsync_2,
                    HttpRequestException => AppStrings.LatticeReminders_ReadAsync_3,
                    OperationCanceledException => AppStrings.LatticeReminders_ReadAsync_4,
                    _ => AppStrings.LatticeReminders_ReadAsync_5
                };
                Show(AppStrings.LatticeReminders_ReadAsync_6(reason), retry: true);
            }
            using var wait = CancellationTokenSource.CreateLinkedTokenSource(Token);
            backoff = wait; machine.Send("waiting");
            try { await delay(TimeSpan.FromMilliseconds(LatticeChart.BackoffMs(attempt)), wait.Token); }
            catch (OperationCanceledException) when (wait.IsCancellationRequested) { }
            finally { backoff = null; machine.Send("reading"); }
        }
    }

    private void Confirm(Setting result)
    {
        Token.ThrowIfCancellationRequested();
        var schema = projectId is null ? "bellteam.lattice-reminders-default.v1" : "bellteam.lattice-reminders.v1";
        if (result.Schema != schema || result.ProjectId != projectId || result.Enabled is not { } enabled)
            throw new BellApiException(AppStrings.LatticeReminders_Confirm_1);
        Confirmed = enabled;
    }

    private void Show(string text, bool ready = false, bool retry = false, bool missing = false)
    {
        Status = text; Ready = ready; CanRetry = retry; Missing = missing;
        Changed?.Invoke();
    }
}

/// <summary>The chart's 工程表の設定 sheet: a scrim over the chart page, the chart name, the 1分ごとの催促 switch and what is happening to it. Close works in every state.</summary>
internal sealed class LatticeReminderSheet : Grid, IDisposable
{
    internal static string Heading  => AppStrings.LatticeReminders_Heading_1;
    internal static string SwitchLabel  => AppStrings.LatticeReminders_SwitchLabel_1;
    private readonly LatticeReminderModel model;
    private readonly LatticeChartFeed feed;
    private readonly ToggleButton toggle = SettingsUi.Switch("#34C759");
    private readonly TextBlock value = Text(AppStrings.LatticeReminders_value_1, 14, Muted);
    private readonly TextBlock status = Text("", 13, Muted, wrap: TextWrapping.Wrap);
    private readonly TextBlock saveError = Text(LatticeReminderModel.SaveFailure, 13, Red, FontWeights.SemiBold, TextWrapping.Wrap);
    private readonly Button retry = Action(AppStrings.ApprovalsWindow_Toolbar_15, "");
    private readonly Button list = Action(AppStrings.LatticeReminders_list_1, "");
    private LatticeConnection previous;

    public LatticeReminderSheet(BellApi api, string projectId, string chartName, LatticeChartFeed feed, CancellationToken connection, Action close, Action showList)
    {
        this.feed = feed; previous = feed.Connection;
        model = new LatticeReminderModel(api, projectId, connection);
        Background = Brush(Colors.Black, 0x59);
        KeyboardNavigation.SetTabNavigation(this, KeyboardNavigationMode.Cycle); KeyboardNavigation.SetControlTabNavigation(this, KeyboardNavigationMode.Cycle);
        System.Windows.Automation.AutomationProperties.SetAutomationId(this, "lattice-reminder-sheet");

        var closeButton = Action(AppStrings.ApprovalsWindow_NotUsable_1, ""); closeButton.Margin = new Thickness(0); closeButton.Click += (_, _) => close();
        System.Windows.Automation.AutomationProperties.SetAutomationId(closeButton, "lattice-reminder-close");
        retry.Click += (_, _) => model.Refresh(); list.Click += (_, _) => showList();
        System.Windows.Automation.AutomationProperties.SetAutomationId(retry, "lattice-reminder-retry");
        System.Windows.Automation.AutomationProperties.SetAutomationId(list, "lattice-reminder-list");
        System.Windows.Automation.AutomationProperties.SetAutomationId(toggle, "lattice-reminder-switch");
        System.Windows.Automation.AutomationProperties.SetName(toggle, SwitchLabel);
        System.Windows.Automation.AutomationProperties.SetAutomationId(status, "lattice-reminder-status");
        System.Windows.Automation.AutomationProperties.SetLiveSetting(status, System.Windows.Automation.AutomationLiveSetting.Polite);
        System.Windows.Automation.AutomationProperties.SetAutomationId(saveError, "lattice-reminder-save-error");
        System.Windows.Automation.AutomationProperties.SetLiveSetting(saveError, System.Windows.Automation.AutomationLiveSetting.Assertive);
        // Click, not Checked: only the person's press asks the server; the model's own redraw never does.
        toggle.Click += (_, _) => { if (toggle.IsChecked is { } next) _ = model.SetAsync(next); };

        var head = new DockPanel { Margin = new Thickness(0, 0, 0, 14) };
        DockPanel.SetDock(closeButton, Dock.Right); head.Children.Add(closeButton);
        head.Children.Add(Text(Heading, 18, Ink, FontWeights.Bold));
        var switchRow = new DockPanel { Margin = new Thickness(0, 12, 0, 0) };
        var control = Row(value, Spaced(toggle, 12)); DockPanel.SetDock(control, Dock.Right); switchRow.Children.Add(control);
        switchRow.Children.Add(Text(SwitchLabel, 15, Ink, FontWeights.SemiBold));
        var body = new StackPanel();
        body.Children.Add(head);
        body.Children.Add(Text(chartName, 14, Muted, FontWeights.SemiBold));
        body.Children.Add(switchRow);
        var note = Text(AppStrings.LatticeReminders_LatticeReminderSheet_2, 12.5, Muted, wrap: TextWrapping.Wrap); note.Margin = new Thickness(0, 10, 0, 0); body.Children.Add(note);
        saveError.Margin = new Thickness(0, 12, 0, 0); status.Margin = new Thickness(0, 12, 0, 0);
        body.Children.Add(saveError); body.Children.Add(status);
        var actions = Row(retry, list); actions.Margin = new Thickness(0, 10, 0, 0); body.Children.Add(actions);
        var frame = Glass(body, 20, new Thickness(22, 18, 22, 20), 0xFA);
        frame.MaxWidth = 460; frame.Margin = new Thickness(24); frame.VerticalAlignment = VerticalAlignment.Center; frame.HorizontalAlignment = HorizontalAlignment.Center;
        System.Windows.Automation.AutomationProperties.SetName(frame, Heading);
        Children.Add(frame);
        model.Changed += Draw; Draw();
        feed.Changed += ConnectionChanged;
        Loaded += (_, _) => closeButton.Focus();
        model.Refresh();
    }

    internal LatticeReminderModel Model => model;

    private void ConnectionChanged()
    {
        var current = feed.Connection;
        var reconnected = current == LatticeConnection.Live && previous != current;
        previous = current;
        if (reconnected) model.Refresh();
    }

    private void Draw()
    {
        toggle.IsChecked = model.Confirmed == true; toggle.IsEnabled = model.Ready;
        value.Text = model.Confirmed switch { true => AppStrings.LatticeReminders_Draw_1, false => AppStrings.LatticeReminders_Draw_2, null => AppStrings.LatticeReminders_value_1 };
        System.Windows.Automation.AutomationProperties.SetHelpText(toggle, value.Text);
        status.Text = model.Status; status.Visibility = model.Status.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        saveError.Visibility = model.SaveFailed ? Visibility.Visible : Visibility.Collapsed;
        retry.Visibility = model.CanRetry ? Visibility.Visible : Visibility.Collapsed;
        list.Visibility = model.Missing ? Visibility.Visible : Visibility.Collapsed;
    }

    public void Dispose() { feed.Changed -= ConnectionChanged; model.Changed -= Draw; model.Dispose(); }
}
