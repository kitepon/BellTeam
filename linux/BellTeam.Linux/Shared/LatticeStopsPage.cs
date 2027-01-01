using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using BellTeam.Core;
using static BellTeam.Linux.LatticeLook;

namespace BellTeam.Linux;

/// <summary>ブロック一覧 (screen-spec.md): every chart's stops, newest first, one 外す per stop confirmed in the row. Reads on open, 読み直す, after every 外す answer; an unreadable answer is read again 1, 2, 4 … 30 s while shown. Saves nothing.</summary>
internal sealed class LatticeStopsPage : UserControl
{
    private readonly LatticeWindow window;
    private BellApi? api;
    private CancellationTokenSource? run, wait;
    private int generation, attempt;
    private LatticeStop?[] stops = [];
    private bool unread, retrying, loading = true, old, login;
    private string? confirmId;
    private readonly HashSet<string> removing = [];
    private readonly Dictionary<string, string> notes = [];
    internal IReadOnlyList<LatticeStopRow> Rows { get; private set; } = [];
    internal string? Confirming => confirmId;
    internal Task Reading { get; private set; } = Task.CompletedTask;
    public bool Running => run is not null;

    public LatticeStopsPage(LatticeWindow window) { this.window = window; Render(); }

    public void Run(BellApi api, CancellationToken connection) { this.api = api; run = CancellationTokenSource.CreateLinkedTokenSource(connection); Read(); }
    public void Stop() { wait?.Cancel(); wait = null; run?.Cancel(); run?.Dispose(); run = null; generation++; }

    internal void Read()
    {
        if (run is not { } source || api is null) return;
        wait?.Cancel(); wait = null;
        Reading = ReadAsync(api, source.Token, ++generation);
    }
    private async Task ReadAsync(BellApi api, CancellationToken token, int mine)
    {
        LatticeBlockers data;
        try { data = await api.BlockersAsync(token); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { return; }
        catch (BellApiException error) when (error.Status == System.Net.HttpStatusCode.NotFound) { if (mine == generation) { loading = false; old = true; Render(); } return; }
        catch (BellApiException error) when (error.RequiresLogin) { if (mine == generation) { loading = false; login = true; Render(); } return; }
        catch (Exception) { if (mine == generation) Retry(token); return; }
        if (mine != generation) return;
        if (data.Schema != LatticeStops.Schema || data.Blockers is null) { Retry(token); return; }
        attempt = 0; loading = retrying = old = login = false; stops = data.Blockers; unread = data.UnreadCharts is { Length: > 0 };
        var ids = stops.Select(stop => stop?.StopId).ToHashSet();
        if (confirmId is not null && !ids.Contains(confirmId)) confirmId = null;
        foreach (var id in notes.Keys.Where(id => !ids.Contains(id)).ToList()) notes.Remove(id);
        Render();
    }
    private async void Retry(CancellationToken token)
    {
        retrying = true; Render();
        var mine = wait = CancellationTokenSource.CreateLinkedTokenSource(token);
        try { await Task.Delay(LatticeChart.BackoffMs(attempt++), mine.Token); }
        catch (OperationCanceledException) { return; }
        finally { mine.Dispose(); }
        if (ReferenceEquals(wait, mine)) { wait = null; Read(); }
    }

    internal void Ask(string stopId) { confirmId = stopId; Render(); }
    internal void Cancel() { confirmId = null; Render(); }
    internal void Escape() { if (confirmId is not null) Cancel(); else window.ShowList(); }

    internal async Task RemoveAsync(LatticeStopRow row)
    {
        if (api is null || run is not { } source) return;
        var id = row.StopId; confirmId = null; notes.Remove(id); removing.Add(id); Render();
        LatticeUnblockOutcome outcome;
        try { outcome = await api.UnblockAsync(row.ProjectId, id, source.Token); }
        catch (OperationCanceledException) { removing.Remove(id); return; }
        removing.Remove(id);
        if (!Running) return;
        if (outcome.Kind == LatticeUnblockKind.Drop) stops = stops.Where(stop => stop?.StopId != id).ToArray();
        else notes[id] = outcome.Kind == LatticeUnblockKind.Refused ? LatticeStops.Refused(outcome.Reason) : LatticeStops.Later;
        Render();
        Read();   // every answer re-reads at once
    }

    private void Render()
    {
        Rows = LatticeStops.Rows(stops, window.Now(), window.Roster, window.OwnerProfile.Name, window.OwnerProfile.AvatarVersion);
        var page = new StackPanel { Margin = LatticeWindow.Compact ? new Thickness(16, 12, 16, 24) : new Thickness(40, 30, 40, 40), MaxWidth = 1180 };
        var header = new DockPanel { Margin = new Thickness(0, 0, 0, 22) };
        var back = Plain(Glass(Row(BackIcon(12, Muted), Spaced(Text(LinuxStrings.Stops_Back, 15, Ink, FontWeight.SemiBold), 8)), 14, new Thickness(12, 8, 14, 8), 0xB3), LinuxStrings.Stops_BackName);
        back.Margin = new Thickness(0, 0, 18, 0); back.Click += (_, _) => window.ShowList(); DockPanel.SetDock(back, Dock.Left); header.Children.Add(back);
        var reload = Action(LinuxStrings.Memory_Reload); reload.VerticalAlignment = VerticalAlignment.Center; reload.Click += (_, _) => Read(); DockPanel.SetDock(reload, Dock.Right); header.Children.Add(reload);
        header.Children.Add(Text(LinuxStrings.Stops_Title, 28, Ink, FontWeight.Bold));
        page.Children.Add(header);
        if (!loading && !retrying && unread) { var line = Text(LatticeStops.Unread, 13, Color.FromRgb(0x9A, 0x63, 0x00), FontWeight.SemiBold, true); line.Margin = new Thickness(4, 0, 0, 14); page.Children.Add(line); }
        if (retrying) { var line = Text(LatticeStops.Retry, 13, Ink, wrap: true); line.Margin = new Thickness(4, 0, 0, 14); page.Children.Add(line); }
        if (loading && !retrying) page.Children.Add(LatticeWindow.Notice(LatticeStops.Loading, null, null));
        else if (old) page.Children.Add(LatticeWindow.Notice(LatticeStops.Old, null, null));
        else if (login) page.Children.Add(LatticeWindow.Notice(LatticeChart.LoginRequired, null, null));
        else if (Rows.Count == 0 && !loading) page.Children.Add(LatticeWindow.Notice(LatticeStops.Empty, null, null));
        else foreach (var row in Rows) page.Children.Add(RowElement(row));
        Content = new ScrollViewer { Content = page, VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Auto };
    }

    private Control RowElement(LatticeStopRow row)
    {
        var id = row.StopId; var busy = removing.Contains(id); var asking = confirmId == id && !busy;
        var info = new StackPanel();
        var title = Text(row.Title, 16, Ink, FontWeight.Bold, true); title.TextTrimming = TextTrimming.CharacterEllipsis; title.MaxLines = 2; info.Children.Add(title);
        var chart = Text(row.Chart, 12.5, Muted); chart.Margin = new Thickness(0, 2, 0, 8); info.Children.Add(chart);
        info.Children.Add(Field(LinuxStrings.Stops_Lane, Person(row.Lane)));
        var reason = Text(row.Reason, 13, Ink, wrap: true); reason.TextTrimming = TextTrimming.CharacterEllipsis; reason.MaxLines = 3;
        info.Children.Add(Field(LinuxStrings.Stops_Reason, reason));
        var by = Person(row.By); if (row.Time.Length > 0) by.Children.Add(Spaced(Text(row.Time, 12.5, Muted), 10));
        info.Children.Add(Field(LinuxStrings.Stops_By, by));
        var main = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*") };
        var glyph = StateGlyph("blocked", 22, Red); glyph.VerticalAlignment = VerticalAlignment.Top; glyph.Margin = new Thickness(0, 2, 14, 0); main.Children.Add(glyph);
        Grid.SetColumn(info, 1); main.Children.Add(info);
        var open = Plain(main, LinuxStrings.Stops_Open(row.Title)); open.HorizontalContentAlignment = HorizontalAlignment.Stretch; open.Click += (_, _) => window.OpenCard(row.ProjectId, row.CardId);

        var act = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(16, 0, 0, 0) };
        if (busy) { var spinning = Action(LinuxStrings.Stops_Removing, null, true); spinning.IsEnabled = false; act.Children.Add(spinning); }
        else if (asking)
        {
            var ask = Text(LatticeStops.Ask, 13, Ink, FontWeight.SemiBold, true); ask.Margin = new Thickness(0, 0, 10, 0); ask.VerticalAlignment = VerticalAlignment.Center; act.Children.Add(ask);
            var confirm = Action(LinuxStrings.Stops_Remove, null, true); confirm.Click += (_, _) => _ = RemoveAsync(row); act.Children.Add(confirm);
            var cancel = Action(LinuxStrings.Stops_Cancel); cancel.Click += (_, _) => Cancel(); act.Children.Add(cancel);
        }
        else
        {
            var remove = Action(LinuxStrings.Stops_Remove); remove.Click += (_, _) => Ask(id);
            AutomationProperties.SetName(remove, LinuxStrings.Stops_RemoveName(row.Title)); act.Children.Add(remove);
        }
        // Wide: the action sits beside the row; a phone puts it under the row so the text keeps its width.
        var stack = new StackPanel();
        if (LatticeWindow.Compact) { act.Margin = new Thickness(36, 10, 0, 0); stack.Children.Add(open); stack.Children.Add(act); }
        else { var dock = new DockPanel(); DockPanel.SetDock(act, Dock.Right); dock.Children.Add(act); dock.Children.Add(open); stack.Children.Add(dock); }
        if (notes.TryGetValue(id, out var note)) { var said = Text(note, 13, Red, FontWeight.SemiBold, true); said.Margin = new Thickness(36, 10, 0, 0); stack.Children.Add(said); }
        var frame = Glass(stack, 18, new Thickness(18, 14, 16, 14)); frame.Margin = new Thickness(0, 0, 0, 12);
        AutomationProperties.SetName(frame, row.Label);
        return frame;
    }
    private StackPanel Person(LatticePerson? person)
    {
        var row = Row(); if (person is not null) row.Children.Add(new LatticeAvatar(person, 18, window.Avatar));
        row.Children.Add(Spaced(Text(LatticeChart.NameOf(person), 13, person is { Known: true } or { Authored: true } ? Ink : Muted), person is null ? 0 : 6));
        return row;
    }
    private static DockPanel Field(string label, Control value)
    {
        var dock = new DockPanel { Margin = new Thickness(0, 0, 0, 4) };
        var name = Text(label, 11.5, Muted); name.Width = 84; name.VerticalAlignment = VerticalAlignment.Top; name.Margin = new Thickness(0, 1, 0, 0); DockPanel.SetDock(name, Dock.Left); dock.Children.Add(name);
        dock.Children.Add(value);
        return dock;
    }
}
