using System.Net;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Threading;
using BellTeam.App;
using BellTeam.Core;

namespace BellTeam.Tests;

public sealed class HarnessListViewTests
{
    private static IEnumerable<T> Descendants<T>(DependencyObject root) where T : DependencyObject { if (root is T found) yield return found; foreach (var child in LogicalTreeHelper.GetChildren(root).OfType<DependencyObject>()) foreach (var item in Descendants<T>(child)) yield return item; }

    [Theory]
    [InlineData("blocked", false)]
    [InlineData("failed", true)]
    public void AServerWithStartTermsOffersTheKeyAndTheTrialInsteadOfItsSentence(string status, bool reasonStays)
    {
        var sent = new List<string>(); Exception? failure = null;
        var thread = new Thread(() =>
        {
            try
            {
                SynchronizationContext.SetSynchronizationContext(new DispatcherSynchronizationContext(Dispatcher.CurrentDispatcher));
                var api = new SetupApi(new BellApi(new Uri("http://localhost"), new StubHandler(async (request, _) =>
                {
                    sent.Add(request.Method + " " + request.RequestUri!.AbsolutePath + " " + (request.Content is null ? "" : await request.Content.ReadAsStringAsync()));
                    return StubHandler.Json("""{"complete":false,"phase":"sign_in","harness":"opencode","harnesses":[],"auth":{"status":"running"}}""", HttpStatusCode.OK);
                })));
                var state = new SetupState { Phase = "sign_in", Harness = "opencode", Complete = false, Harnesses = [new("opencode", "OpenCode")], StartTerms = "the terms", Auth = new() { Status = status, Message = "server sentence" } };
                using var view = new OnboardingView(api, state, _ => Task.CompletedTask, () => { });
                var texts = Descendants<TextBlock>(view).Select(block => block.Text).ToArray();
                Assert.Contains("the terms", texts); Assert.Equal(reasonStays, texts.Contains("server sentence"));
                Assert.Empty(sent);
                var agree = Descendants<Button>(view).Single(button => AutomationProperties.GetAutomationId(button) == "setup-opencode-agree");
                Assert.Single(Descendants<Button>(view), button => AutomationProperties.GetAutomationId(button) == "setup-opencode-key");
                agree.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                var until = DateTime.UtcNow.AddSeconds(5);
                while (sent.Count == 0 && DateTime.UtcNow < until) { var frame = new DispatcherFrame(); Dispatcher.CurrentDispatcher.BeginInvoke(DispatcherPriority.Background, () => frame.Continue = false); Dispatcher.PushFrame(frame); }
                Assert.StartsWith("POST /api/setup/auth/start", sent[0]); Assert.Contains("\"terms_shown\":true", sent[0]);
            }
            catch (Exception error) { failure = error; }
            finally { Dispatcher.CurrentDispatcher.InvokeShutdown(); }
        });
        thread.SetApartmentState(ApartmentState.STA); thread.Start(); thread.Join();
        if (failure is not null) throw new Exception(failure.ToString());
    }
}
