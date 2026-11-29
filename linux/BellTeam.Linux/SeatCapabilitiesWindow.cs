using System.Net;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Threading;
using BellTeam.Core;

namespace BellTeam.Linux;

internal sealed class SeatCapabilitiesWindow : Window
{
    internal static string Label => LinuxStrings.SeatCapabilitiesWindow_Label_1;
    internal Task InitialRead { get; private set; } = Task.CompletedTask;

    private readonly SeatCapabilitiesView details = new();
    private readonly Button refresh = InspectorUi.Bordered(LinuxStrings.SeatCapabilitiesWindow_refresh_1);
    private CancellationTokenSource? backoff;

    public SeatCapabilitiesWindow(LinuxWorkspace workspace, string botId)
    {
        var api = workspace.Management.Api;
        var connection = workspace.ConnectionToken;
        var life = CancellationTokenSource.CreateLinkedTokenSource(connection);
        var token = life.Token;
        var registration = connection.Register(() => Dispatcher.UIThread.Post(() => { if (IsVisible) Close(); }));
        Title = Label;
        Width = 520;
        Height = 550;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        Background = BellTheme.ConversationBackground;
        refresh.Margin = new Thickness(16, 12, 16, 0);
        var content = new DockPanel { Children = { refresh, new ScrollViewer { Content = details } } };
        DockPanel.SetDock(refresh, Dock.Top);
        Content = content;
        Opened += (_, _) => InitialRead = ReadAsync(api, botId, token);
        refresh.Click += (_, _) =>
        {
            if (backoff is { } waiting) waiting.Cancel();
            else _ = ReadAsync(api, botId, token);
        };
        Closed += (_, _) =>
        {
            registration.Dispose();
            life.Cancel();
            life.Dispose();
        };
    }

    internal void ShowFor(Control anchor)
    {
        if (OwnerWindow.Of(anchor) is { } owner) Show(owner);
        else Show();
    }

    private async Task ReadAsync(BellApi api, string botId, CancellationToken token)
    {
        for (var attempt = 0; !token.IsCancellationRequested; attempt++)
        {
            refresh.IsEnabled = false;
            details.ShowLoading(LinuxStrings.SeatCapabilitiesWindow_ReadAsync_1);
            try
            {
                var result = await api.ReadSeatCapabilitiesAsync(botId, token);
                token.ThrowIfCancellationRequested();
                ShowResult(result);
                refresh.IsEnabled = true;
                return;
            }
            catch (Exception) when (token.IsCancellationRequested) { return; }
            catch (BellApiException error) when (error.RequiresLogin)
            {
                details.ShowUnavailable(LinuxStrings.SeatCapabilitiesWindow_ReadAsync_2);
                return;
            }
            catch (BellApiException error) when (error.Status == HttpStatusCode.Forbidden)
            {
                details.ShowUnavailable(LinuxStrings.SeatCapabilitiesWindow_ReadAsync_3);
                return;
            }
            catch (Exception error)
            {
                details.ShowUnavailable(LinuxStrings.SeatCapabilitiesWindow_ReadAsync_4(error.Message));
            }

            using var delay = CancellationTokenSource.CreateLinkedTokenSource(token);
            backoff = delay;
            refresh.IsEnabled = true;
            try { await Task.Delay(ReconnectBackoff.Ms(attempt), delay.Token); }
            catch (OperationCanceledException) when (delay.IsCancellationRequested) { }
            finally { backoff = null; }
        }
    }

    private void ShowResult(SeatCapabilitiesRead read)
    {
        if (read.Snapshot is { Seat: { } seat, Capabilities: { } operations })
        {
            details.ShowSnapshot(LinuxStrings.SeatCapabilitiesWindow_ShowResult_1, Liveness(seat), LinuxStrings.SeatCapabilitiesWindow_ShowResult_2,
                OperationLabels().Select(item => (item.Label, Status(operations.GetValueOrDefault(item.Key)?.Status))));
            return;
        }
        details.ShowUnavailable(read.Status switch
        {
            SeatCapabilitiesReadStatus.RouteUnavailable => LinuxStrings.SeatCapabilitiesWindow_ShowResult_3,
            SeatCapabilitiesReadStatus.MemberMissing => LinuxStrings.SeatCapabilitiesWindow_ShowResult_4,
            _ => LinuxStrings.SeatCapabilitiesWindow_ShowResult_5,
        });
    }

    private static string Liveness(SeatCapabilityState seat) => (seat.TemporaryAvailability, seat.State) switch
    {
        ("available", "busy") => LinuxStrings.LatticeWindow_RenderToolbar_6,
        ("available", "blocked") => LinuxStrings.SeatCapabilitiesWindow_Liveness_2,
        ("available", _) => LinuxStrings.SeatCapabilitiesWindow_Liveness_3,
        ("temporarily_unavailable", "hibernated") => LinuxStrings.GoalViews_Title_6,
        ("temporarily_unavailable", _) => LinuxStrings.SeatCapabilitiesWindow_Liveness_5,
        _ => LinuxStrings.SeatCapabilitiesWindow_Liveness_6,
    };

    private static string Status(string? status) => status switch
    {
        "supported" => LinuxStrings.SeatCapabilitiesWindow_Status_1,
        "unsupported" => LinuxStrings.SeatCapabilitiesWindow_Status_2,
        _ => LinuxStrings.SeatCapabilitiesWindow_Liveness_6,
    };

    private static (string Key, string Label)[] OperationLabels() =>
    [
        ("stream_read", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_1),
        ("approval_inspect_respond", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_2),
        ("stream_answer", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_3),
        ("mode_selection", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_4),
        ("inspection", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_5),
        ("compact", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_6),
        ("review", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_7),
        ("mcp_controls", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_8),
        ("revert", LinuxStrings.SeatCapabilitiesWindow_OperationLabels_9),
    ];
}
