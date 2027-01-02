using System.Net;
using System.Net.Http;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Threading;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class RetentionViewTests
{
    [Fact]
    public void NothingIsSelectedOrSavableUntilAChoiceAndAnOlderServerGetsNoRow()
    {
        RunSta(() =>
        {
            var sent = new List<string>();
            var routes = true;
            using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler(async (request, token) =>
            {
                var path = request.RequestUri!.AbsolutePath;
                if (path.StartsWith("/api/retention"))
                {
                    if (!routes) return StubHandler.Json("""{"error":"NOT_FOUND"}""", HttpStatusCode.NotFound);
                    if (request.Method == HttpMethod.Put) { sent.Add(await request.Content!.ReadAsStringAsync(token)); return StubHandler.Json("""{"policy":{"version":1,"mode":"delete","destination":null,"days":{"chat":90}}}"""); }
                    // A saved destination this server does not offer: nothing may be preselected.
                    return StubHandler.Json(sent.Count == 0
                        ? """{"policy":{"version":1,"mode":"move","destination":"drive","days":{"chat":90,"lattice":90}},"destinations":{"nas":{"ready":false,"reason":"not_configured"}},"lastRun":null,"waiting":null}"""
                        : """{"policy":{"version":1,"mode":"delete","destination":null,"days":{"chat":90}},"destinations":{},"lastRun":null,"waiting":null}""");
                }
                return StubHandler.Json(path switch { "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => ApiTests.Bots, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, "/api/owner" => ApiTests.Owner, _ => ApiTests.Page });
            })));
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var offered = false;
            var view = new RetentionView(workspace, default, value => offered = value);
            Await(view.ReadAsync(reset: true));
            Button Save() => Descendants<Button>(view).Single(button => button.Content as string == "保存");
            Assert.True(offered);
            Assert.Contains(Descendants<TextBlock>(view), note => note.Text.StartsWith("期間を過ぎた完了済みの工程", StringComparison.Ordinal));
            Assert.All(Descendants<RadioButton>(view), choice => Assert.False(choice.IsChecked));
            Assert.False(Save().IsEnabled);

            Descendants<RadioButton>(view).First().IsChecked = true; Pump();
            Assert.True(Save().IsEnabled);
            Save().RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            var until = DateTime.UtcNow.AddSeconds(5);
            while (sent.Count == 0 || !Save().IsEnabled) { if (DateTime.UtcNow > until) throw new TimeoutException(); Pump(); Thread.Sleep(1); }
            Assert.Equal("""{"version":1,"mode":"delete","destination":null,"days":{"chat":90,"lattice":90}}""", Assert.Single(sent));

            routes = false;
            Await(view.ReadAsync(reset: false));
            Assert.False(offered);
            Assert.Empty(Descendants<Button>(view));
        });
    }

    [Fact]
    public void KindsAreGroupedByWhatTheModeDoesAndThroughlineIsRed()
    {
        RunSta(() =>
        {
            var sent = new List<string>();
            using var workspace = new Workspace(origin => new BellApi(origin, new StubHandler(async (request, token) =>
            {
                var path = request.RequestUri!.AbsolutePath;
                const string days = """{"chat":90,"workdirs":14,"transcripts":30,"projects":14,"lattice":30,"throughline":7}""";
                if (request.Method == HttpMethod.Put) { sent.Add(await request.Content!.ReadAsStringAsync(token)); return StubHandler.Json($$$"""{"policy":{"version":1,"mode":"delete","destination":null,"days":{{{days}}}}}"""); }
                if (path == "/api/retention") return StubHandler.Json($$$"""{"policy":{"version":1,"mode":"move","destination":"nas","days":{{{days}}}},"destinations":{"nas":{"ready":true}},"lastRun":null,"waiting":null}""");
                return StubHandler.Json(path switch { "/api/session" => """{"authenticated":true,"authMode":"local"}""", "/api/bots" => ApiTests.Bots, "/api/queue" => ApiTests.EmptyQueue, "/api/rooms" => ApiTests.Rooms, "/api/owner" => ApiTests.Owner, _ => ApiTests.Page });
            })));
            Await(workspace.ConnectAsync("http://localhost", listen: false));
            var view = new RetentionView(workspace, default, _ => { });
            Await(view.ReadAsync(reset: true));
            IEnumerable<string> Texts() => Descendants<TextBlock>(view).Select(text => text.Text);
            TextBlock Warning() => Descendants<TextBlock>(view).Single(text => text.Text.StartsWith("退避せずに消します", StringComparison.Ordinal));
            Assert.Contains("保存先へ移すもの", Texts());
            Assert.Contains("コピーせずに消すもの", Texts());
            Assert.Same(SettingsUi.Red, Warning().Foreground);

            Descendants<RadioButton>(view).First().IsChecked = true; Pump();
            Assert.Contains("対象外（消しません）", Texts());
            Assert.DoesNotContain("コピーせずに消すもの", Texts());
            Assert.Same(SettingsUi.Red, Warning().Foreground);
            Descendants<Button>(view).Single(button => button.Content as string == "保存").RaiseEvent(new RoutedEventArgs(System.Windows.Controls.Primitives.ButtonBase.ClickEvent));
            var until = DateTime.UtcNow.AddSeconds(5);
            while (sent.Count == 0) { if (DateTime.UtcNow > until) throw new TimeoutException(); Pump(); Thread.Sleep(1); }
            Assert.Contains("\"workdirs\":14", sent[0]);
        });
    }

    private static IEnumerable<T> Descendants<T>(DependencyObject root) where T : DependencyObject
    {
        if (root is T found) yield return found;
        foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()) foreach (var item in Descendants<T>(child)) yield return item;
    }
    private static void Pump() { var frame = new DispatcherFrame(); Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, new Action(() => frame.Continue = false)); Dispatcher.PushFrame(frame); }
    private static void Await(Task task) { var end = DateTime.UtcNow.AddSeconds(5); while (!task.IsCompleted) { if (DateTime.UtcNow > end) throw new TimeoutException(); Pump(); Thread.Sleep(1); } task.GetAwaiter().GetResult(); }
    private static void RunSta(Action action)
    {
        Exception? failure = null; var thread = new Thread(() => { try { SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher)); action(); } catch (Exception error) { failure = error; } finally { Dispatcher.CurrentDispatcher.InvokeShutdown(); } });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join(); if (failure is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(failure).Throw();
    }
}
