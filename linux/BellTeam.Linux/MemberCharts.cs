using System.Net;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia;
using BellTeam.Core;

namespace BellTeam.Linux;

// Mac DesktopInspector a91: one button per chart this member made (createdBy), read once per shown member; a tap opens it in the 工程表 window.
// An older server (404) or sign-in shows none; any other failure says so and retries with the shared backoff until it reads or another member is shown.
// A chart with no tasks left (counts.total == 0) gets no button; an older server without counts keeps it.
// Shared by the Linux inspector (ProfileView) and the Android member page, which has no inspector.
internal sealed class MemberCharts(LinuxWorkspace workspace, Action<string> open, Action changed)
{
    private string? chartsFor;
    private int epoch;
    private LatticeChartSummary[] owned = [];
    private string? problem;
    public Task Task { get; private set; } = Task.CompletedTask;

    public void Show(string? botId)
    {
        if (botId == chartsFor) return;
        chartsFor = botId; epoch++; owned = []; problem = null;
        if (botId is not null) Task = LoadAsync(botId, epoch);
    }

    private async Task LoadAsync(string botId, int generation)
    {
        for (var attempt = 0; generation == epoch; attempt++)
        {
            var token = workspace.ConnectionToken;
            try
            {
                await Task.Delay(ReconnectBackoff.Ms(attempt), token);
                var list = await workspace.Management.Api.ChartsAsync(token);
                if (generation != epoch) return;
                owned = list.Charts.Where(chart => chart.CreatedBy == botId && chart.Counts is not { Total: 0 }).ToArray(); problem = null; changed();
                return;
            }
            // A dropped connection or sign-in: the next showing of this member reads again.
            catch (OperationCanceledException) when (token.IsCancellationRequested) { if (generation == epoch) chartsFor = null; return; }
            catch (BellApiException error) when (error.RequiresLogin) { if (generation == epoch) chartsFor = null; return; }
            catch (BellApiException error) when (error.Status == HttpStatusCode.NotFound) { return; }
            catch (Exception) { if (generation != epoch) return; problem = LinuxStrings.ProfileView_LoadChartsAsync_1; changed(); }
        }
    }

    public void Fill(Panel target)
    {
        target.Children.Clear();
        foreach (var chart in owned)
        {
            var name = LatticeChart.ChartName(chart.Name, chart.CreatedBy, id => workspace.Bots.FirstOrDefault(bot => bot.Id == id)?.DisplayName);
            var button = InspectorUi.Bordered(LinuxStrings.ProfileView_RenderCharts_1(name), InspectorIcons.Stack); button.Margin = new Thickness(0, 12, 0, 0);
            var id = chart.ProjectId; button.Click += (_, _) => open(id);
            AutomationProperties.SetAutomationId(button, "bot-lattice-chart-" + id); target.Children.Add(button);
        }
        if (problem is { } text) { var note = InspectorUi.Note(text, BellTheme.Muted); note.Margin = new Thickness(0, 12, 0, 0); target.Children.Add(note); }
    }
}
