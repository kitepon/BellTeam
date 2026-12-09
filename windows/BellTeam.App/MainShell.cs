using System.Windows;

namespace BellTeam.App;

// The language switch without a restart: every label is built from the resources when its window is built, so the main window is rebuilt on the same workspace and every other window is closed
// (the singletons that were open are opened again). The workspace then connects again, so what the server wrote (Accept-Language) comes back in the new language.
internal static class MainShell
{
    public static async Task<MainWindow> ReplaceAsync(MainWindow old, Func<MainWindow> create, string server, SettingsPage? settings, Func<MainWindow, string, Task>? connect = null)
    {
        var approvals = ApprovalsWindow.Current is not null; var lattice = LatticeWindow.Current is not null; var graph = WorkGraphWindow.Current is not null;
        foreach (var other in Application.Current.Windows.OfType<Window>().Where(window => !ReferenceEquals(window, old)).ToArray()) other.Close();
        var fresh = create();
        var bounds = old.WindowState == WindowState.Normal ? new Rect(old.Left, old.Top, old.Width, old.Height) : old.RestoreBounds;
        fresh.WindowStartupLocation = WindowStartupLocation.Manual; fresh.Left = bounds.Left; fresh.Top = bounds.Top; fresh.Width = bounds.Width; fresh.Height = bounds.Height;
        if (old.WindowState == WindowState.Maximized) fresh.WindowState = WindowState.Maximized;
        Application.Current.MainWindow = fresh; fresh.Show();
        old.Reloading = true; old.Close();
        if (server.Length != 0) await (connect is null ? fresh.ConnectAsync(server) : connect(fresh, server));
        if (settings is { } page) fresh.ShowSettings(page);
        if (approvals) fresh.ShowApprovals();
        if (lattice) fresh.ShowLattice();
        if (graph) fresh.ShowWorkGraph();
        return fresh;
    }
}
