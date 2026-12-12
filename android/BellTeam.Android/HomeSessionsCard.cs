using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using BellTeam.Core;
using BellTeam.Linux;
using static BellTeam.Linux.SettingsUi;

namespace BellTeam.Android;

// Contract 1.75 11.12 (parent settings): the devices signed in to the user's server, one row each, with an end button per row (iOS ServerSessionsSection is the pattern). Read and ended through the Core port PlanningApi.HomeSessionsAsync / EndHomeSessionAsync;
// the app's own row ends the whole sign-out (the same callback as the settings page's sign-out), the other rows end only that device.
public sealed class HomeSessionsCard : StackPanel
{
    private readonly LinuxWorkspace workspace; private readonly Action signOut; private readonly CancellationToken token;
    private HomeSessionEntry[]? rows; private string? failure; private bool busy;

    public HomeSessionsCard(LinuxWorkspace workspace, Action signOut, CancellationToken token)
    { this.workspace = workspace; this.signOut = signOut; this.token = token; Render(); _ = ReadAsync(); }

    private async Task ReadAsync()
    {
        try { rows = await workspace.Planning.HomeSessionsAsync(token); failure = null; }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { failure = UserError.Text(error); }
        Dispatcher.UIThread.Post(Render);
    }

    private async Task EndAsync(HomeSessionEntry row)
    {
        if (row.Current) { signOut(); return; }
        busy = true; Render();
        try { await workspace.Planning.EndHomeSessionAsync(row.Id, token); rows = await workspace.Planning.HomeSessionsAsync(token); failure = null; }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (Exception error) { failure = UserError.Text(error); }
        busy = false; Render();
    }

    private void Render()
    {
        Children.Clear();
        Children.Add(Text(HomeSessionText.Title, 16, Ink, FontWeight.Bold));
        if (rows is null && failure is null) Children.Add(Text(HomeSessionText.Loading, 13, Muted, null, new Thickness(0, 6, 0, 0)));
        if (rows is { } list)
        {
            Children.Add(Text(HomeSessionText.Summary(list.Length), 13, Muted, null, new Thickness(0, 6, 0, 0)));
            foreach (var row in list)
            {
                var title = HomeSessionText.KindOf(row) + (row.Current ? " (" + HomeSessionText.ThisApp + ")" : "");
                Children.Add(Text(title, 14, Ink, FontWeight.SemiBold, new Thickness(0, 12, 0, 0)));
                if (HomeSessionText.Times(row) is { Length: > 0 } times) Children.Add(Text(times, 12, Muted));
                var end = Capsule(HomeSessionText.Button(row), Fill, Ink, 8, 13, new Thickness(14, 8)); end.FontWeight = FontWeight.Normal; end.HorizontalAlignment = HorizontalAlignment.Left; end.Margin = new Thickness(0, 6, 0, 0); end.IsEnabled = !busy;
                end.Click += async (_, _) => await EndAsync(row);
                Children.Add(end);
            }
        }
        if (failure is not null) Children.Add(Banner(failure));
    }
}
